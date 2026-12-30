import { it as effectIt } from "@effect/vitest"
import { Array as Arr, Effect, Schema } from "effect"
import { Component, Head, Route, Router, RouterStack } from "effect/ui"
import { Html, HtmlHead, HtmlServer } from "effect/ui/html"
import { TestHost } from "effect/ui/testing"
import { assert, describe, it } from "vitest"

const AppRoute = Route.union({
  Home: Route.make("/"),
  Person: Route.make("/people/:id", { params: { id: Schema.Number } })
})

describe("RouterStack.follow", () => {
  it("keeps the top entry's id for a route on the same page, and never reuses an id", () => {
    const person = (id: number) => AppRoute.Person({ params: { id } })
    const ids = (stack: RouterStack.Stack<typeof AppRoute.Type>) => stack.map((entry) => entry.id)
    let stack: RouterStack.Stack<typeof AppRoute.Type> = [
      { id: 0, route: AppRoute.Home() },
      { id: 1, route: person(1) }
    ]
    stack = RouterStack.follow(AppRoute, stack, {
      index: 1,
      id: 2,
      route: person(2)
    })
    assert.deepStrictEqual(ids(stack), [0, 2])
    stack = RouterStack.follow(AppRoute, stack, {
      index: 1,
      id: 3,
      route: person(2)
    })
    assert.deepStrictEqual(ids(stack), [0, 2])
    // A new entry's id is never one the stack holds.
    stack = RouterStack.follow(AppRoute, stack, {
      index: 2,
      id: 2,
      route: person(2)
    })
    assert.deepStrictEqual(ids(stack), [0, 2, 3])
  })
})

describe("RouterStack.layer", () => {
  it("starts each build at `url`, on a history of its own", async () => {
    const layer = RouterStack.layer({
      routes: AppRoute,
      url: AppRoute.Person.href({ params: { id: 2 } })
    })
    const visit = Effect.gen(function*() {
      const router = yield* Router.Router
      const start = router.location().route
      yield* router.push(AppRoute.Person({ params: { id: 1 } }))
      return start
    }).pipe(Effect.provide(layer), Effect.scoped)
    const start = AppRoute.Person({ params: { id: 2 } })
    assert.deepStrictEqual(await Effect.runPromise(visit), start)
    assert.deepStrictEqual(await Effect.runPromise(visit), start)
  })
})

type Stack = RouterStack.Stack<typeof AppRoute.Type>

const stackOf = (ids: Arr.NonEmptyReadonlyArray<number>): Stack =>
  Arr.map(ids, (id, index) => ({
    id: index,
    route: id === 0 ? AppRoute.Home() : AppRoute.Person({ params: { id } })
  }))

const titleOf = (route: typeof AppRoute.Type) => route._tag === "Home" ? "Home" : `Person ${route.params.id}`

describe("RouterStack.Screens", () => {
  effectIt.effect(
    "draws every entry, keeps a covered one's Model, and takes the head from the top one",
    () =>
      Effect.gen(function*() {
        let inits = 0
        const Page = Component.define({
          name: "Page",
          props: Schema.Struct({ title: Schema.String }),
          model: Schema.Null,
          message: Schema.Never
        }).make({
          init: () => {
            inits++
            return null
          },
          update: ($) => $.model,
          head: ({ props }) => [Head.title(props.title)],
          view: (h) => h.text(h.props.title)
        })
        const App = Component.define({
          name: "App",
          model: Schema.NonEmptyArray(Schema.Number),
          message: Schema.NonEmptyArray(Schema.Number)
        }).make({
          init: () => [0],
          update: (_, ids) => ids,
          view: (h, ids) =>
            h.el(
              "main",
              RouterStack.Screens(h, {
                entries: stackOf(ids),
                screen: (s, { route }, covered) =>
                  s.el("section").attr("hidden", covered ? "" : undefined).children(
                    Page(s, { key: "page", props: { title: titleOf(route) } })
                  )
              })
            )
        })
        const root = yield* TestHost.mount(App, {})
        yield* TestHost.settle
        assert.strictEqual(root.head().title, "Home")
        root.send([0, 1])
        yield* TestHost.settle
        assert.strictEqual(root.text(), "HomePerson 1")
        assert.strictEqual(root.head().title, "Person 1")
        root.send([0])
        yield* TestHost.settle
        assert.strictEqual(root.text(), "Home")
        assert.strictEqual(root.head().title, "Home")
        assert.strictEqual(inits, 2)
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer()))
  )

  it("leaves a covered screen's HTML head entries out", async () => {
    const Page = Html.component({
      name: "Page",
      props: Schema.Struct({ title: Schema.String }),
      model: Schema.Null,
      message: Schema.Never
    }).make({
      init: () => null,
      update: ($) => $.model,
      head: ({ props }) => [
        Head.title(props.title),
        HtmlHead.meta({ name: "description", content: props.title }),
        HtmlHead.bodyClass(props.title === "Home" ? "home" : "person")
      ],
      view: (h) => h.p(h.props.title)
    })
    const App = Html.component({
      name: "App",
      model: Schema.Null,
      message: Schema.Never
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) =>
        h.main(RouterStack.Screens(h, {
          entries: stackOf([0, 1]),
          screen: (s, { route }, covered) =>
            s.el("section").attr("hidden", covered ? "" : undefined).children(
              Page(s, { key: "page", props: { title: titleOf(route) } })
            )
        }))
    })
    const rendered = await Effect.runPromise(HtmlServer.renderToHtml(App, {}))
    assert.include(rendered.head, "<title data-eui>Person 1</title>")
    assert.include(rendered.head, "content=\"Person 1\"")
    assert.notInclude(rendered.head, "Home")
    assert.include(rendered.html, "Home")
  })
})
