import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, Feature, Head, Query, Route, Router, type Subscription, UiSchema } from "effect/ui"
import { TestHost } from "effect/ui/testing"
import { describe, expect, it } from "tstyche"

const AppRoute = Route.union({
  Home: Route.make("/"),
  Person: Route.make("/people/:id", {
    params: { id: Schema.Number },
    search: { tab: Schema.optional(Schema.String) }
  }),
  Files: Route.make("/files/*"),
  NotFound: Route.make("/*")
})
type AppRoute = typeof AppRoute.Type

const Search = Route.union({
  Search: Route.make("/search", {
    search: {
      q: Schema.optional(Schema.String),
      page: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1)))
    }
  })
})

describe("Route", () => {
  it("requires a Schema for every :param", () => {
    expect(Route.make).type.not.toBeCallableWith("/people/:id")
    expect(Route.make).type.not.toBeCallableWith("/people/:id", { params: {} })
    expect(Route.make).type.not.toBeCallableWith("/people/:id/:tab", {
      params: { id: Schema.Number }
    })
    expect(Route.make).type.toBeCallableWith("/people/:id", {
      params: { id: Schema.Number }
    })
    expect(Route.make).type.toBeCallableWith("/people", {
      search: { q: Schema.String }
    })
  })

  it("types each route value, with a rest param for a trailing *", () => {
    expect<Extract<AppRoute, { _tag: "Home" }>>().type.toBe<
      { readonly _tag: "Home"; readonly params: {}; readonly search: {} }
    >()
    expect<Extract<AppRoute, { _tag: "Person" }>>().type.toBe<{
      readonly _tag: "Person"
      readonly params: { readonly id: number }
      readonly search: { readonly tab?: string | undefined }
    }>()
    expect<Extract<AppRoute, { _tag: "Files" }>["params"]>().type.toBe<
      { readonly "*": string }
    >()
  })

  it("types a defaulted search field as required, and lets make leave it out", () => {
    expect<typeof Search.Type["search"]>().type.toBe<
      { readonly q?: string | undefined; readonly page: number }
    >()
    expect(Search.make).type.toBeCallableWith({ _tag: "Search" })
    expect(Search.make).type.toBeCallableWith({
      _tag: "Search",
      search: { q: "a" }
    })
    expect(Search.make).type.toBeCallableWith({
      _tag: "Search",
      search: { page: 2 }
    })
    expect(Search.make).type.not.toBeCallableWith({
      _tag: "Search",
      search: { page: "2" }
    })
  })

  it("has a constructor per route, whose argument is optional when make needs only the tag", () => {
    expect(AppRoute.Home()).type.toBe<Extract<AppRoute, { _tag: "Home" }>>()
    expect(AppRoute.Person({ params: { id: 1 } })).type.toBe<
      Extract<AppRoute, { _tag: "Person" }>
    >()
    expect(AppRoute.Person).type.not.toBeCallableWith()
    expect(AppRoute.Person).type.not.toBeCallableWith({ params: { id: "1" } })
    expect(Search.Search).type.toBeCallableWith()
    expect(Search.Search).type.toBeCallableWith({ search: { page: 2 } })
    expect(AppRoute.subset(["Home"])).type.not.toHaveProperty("Person")
  })

  it("gives each constructor href, and a navigable union's push and replace, which take its argument", () => {
    const Navigation = Router.navigable(AppRoute)
    expect(Navigation.Person.push).type.toBeCallableWith({ params: { id: 1 } })
    expect(Navigation.Person.push).type.not.toBeCallableWith({
      params: { id: "1" }
    })
    expect(Navigation.subset(["Home"]).Home.replace).type.toBeCallableWith()
    expect(AppRoute.Person.href({ params: { id: 1 } })).type.toBe<string>()
    expect(AppRoute.Home).type.not.toHaveProperty("push")
  })

  it("rejects reserved tags", () => {
    expect(Route.union).type.not.toBeCallableWith({ parse: Route.make("/") })
    expect(Route.union).type.not.toBeCallableWith({ Type: Route.make("/") })
    expect(Route.union).type.not.toBeCallableWith({ name: Route.make("/") })
    expect(Route.union).type.not.toBeCallableWith({ valueOf: Route.make("/") })
    // oxlint-disable-next-line unicorn/no-thenable
    expect(Route.union).type.not.toBeCallableWith({ then: Route.make("/") })
    expect(Route.union).type.toBeCallableWith({ Parse: Route.make("/") })
    expect(Route.union).type.not.toBeCallableWith({ catchAll: Route.make("/") })
  })

  it("types catchAll as a tag of the union", () => {
    expect(AppRoute.catchAll).type.toBe<
      "Home" | "Person" | "Files" | "NotFound" | undefined
    >()
  })

  it("prints only the union's own route values", () => {
    expect(AppRoute.print).type.toBeCallableWith(AppRoute.Home())
    expect(AppRoute.print).type.not.toBeCallableWith({
      _tag: "Elsewhere",
      params: {},
      search: {}
    })
  })
})

describe("Router", () => {
  it("puts the navigation Commands a component runs in its requirements", () => {
    const Message = UiSchema.TaggedEnum({ Go: {}, Done: {} })
    const Nav = Component.define({
      name: "Nav",
      model: Schema.Struct({ n: Schema.Number }),
      message: Message
    }).make({
      init: () => ({ n: 0 }),
      update: ($, message) =>
        message._tag === "Go"
          ? $.run(
            Router.navigable(AppRoute).Home.push().pipe(
              Command.map(() => Message.Done())
            )
          )
          : $.model,
      subscriptions: () => [Router.subscription(AppRoute, AppRoute.Home(), () => Message.Done())],
      view: (h) => h.text("")
    })
    expect<Component.Requirements<typeof Nav>>().type.toBe<
      Router.Push | Router.Router
    >()
  })

  it("takes only complete route values of the given union", () => {
    const person = AppRoute.Person({ params: { id: 1 } })
    expect(Router.push).type.toBeCallableWith(AppRoute, person)
    const People = AppRoute.subset(["Person"])
    expect(Router.replace).type.toBeCallableWith(
      People,
      People.Person({ params: { id: 1 } })
    )
    expect(Router.push).type.not.toBeCallableWith(AppRoute, { _tag: "Person" })
    expect(Router.push).type.not.toBeCallableWith(AppRoute, {
      _tag: "Person",
      params: {},
      search: {}
    })
    expect(Router.replace).type.not.toBeCallableWith(AppRoute, {
      _tag: "Elsewhere",
      params: {},
      search: {}
    })
    expect(Router.push).type.not.toBeCallableWith(AppRoute.subset(["Home"]), {
      _tag: "Person",
      params: { id: 1 },
      search: {}
    })
    // The Command classes only take what push and replace build.
    expect(Router.Push.make).type.not.toBeCallableWith({ _tag: "Person" })
    expect(Router.Replace.make).type.not.toBeCallableWith(person)
  })

  it("subscribes only to a route union", () => {
    const Tagged = Schema.TaggedUnion({ Home: {} })
    expect(Router.subscription).type.not.toBeCallableWith(Tagged, {
      _tag: "Home"
    }, () => 1)
    expect(Router.subscription).type.not.toBeCallableWith(AppRoute, {
      _tag: "Person"
    }, () => 1)
    expect(Router.subscription).type.not.toBeCallableWith(
      AppRoute.subset(["Home"]),
      AppRoute.Person({ params: { id: 1 } }),
      () => 1
    )
    expect(
      Router.subscription(AppRoute, AppRoute.Home(), (route) => route._tag)
    ).type.toBe<
      Subscription.Subscription<AppRoute["_tag"], Router.Router>
    >()
  })

  it("blocked is a Subscription a component returns while the Model says so", () => {
    expect(Router.blocked("form")).type.toBe<
      Subscription.Subscription<never, Router.Router>
    >()
    const Form = Component.define({
      name: "Form",
      model: Schema.Struct({ dirty: Schema.Boolean }),
      message: Schema.Never
    }).make({
      init: () => ({ dirty: false }),
      update: ($) => $.model,
      subscriptions: ({ model }) => [model.dirty && Router.blocked("form")],
      view: (h) => h.text("")
    })
    expect<Component.Requirements<typeof Form>>().type.toBe<Router.Router>()
    expect(Router).type.not.toHaveProperty("Block")
    expect(Router).type.not.toHaveProperty("Unblock")
  })

  it("gives head the props, as subscriptions get them", () => {
    const Page = Component.define({
      name: "Page",
      props: Schema.Struct({ title: Schema.String }),
      model: Schema.Struct({}),
      message: Schema.Never
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      head: ({ props, queries }) => {
        expect(props).type.toBe<{ readonly title: string }>()
        expect(queries).type.toBe<{}>()
        return [Head.title(props.title)]
      },
      view: (h) => h.text("")
    })
    expect<Component.Requirements<typeof Page>>().type.toBe<never>()
  })
})

class GetPerson extends Query.Service<GetPerson>()(
  "typetest/GetPerson",
  {
    args: { id: Schema.Number },
    success: Schema.String,
    error: Schema.Never,
    staleTime: "1 minute"
  }
) {
  static readonly layer = this.toLayer(({ id }) => Effect.succeed(`Person ${id}`))
}

const PersonPage = Component.define({
  name: "PersonPage",
  props: Schema.Struct({ id: Schema.Number }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: {
    person: { query: GetPerson, args: ({ props }) => ({ id: props.id }) }
  }
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.text(
      AsyncResult.isSuccess(h.queries.person)
        ? h.queries.person.value
        : "person"
    )
})

const HomePage = Component.define({
  name: "HomePage",
  model: Schema.Struct({}),
  message: Schema.Never
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => h.text("home")
})

/** Declares the person page, which provides its own read. */
const Declarer = Component.define({
  name: "Declarer",
  model: Schema.Struct({}),
  message: Schema.Never
}).make({
  init: () => ({}),
  update: ($) => $.model,
  subscriptions: () => [
    Router.prefetch(AppRoute, {
      Home: () => [Router.page(HomePage)],
      Person: (
        { params }
      ) => [
        Router.page(PersonPage.pipe(Component.provide(GetPerson.layer)), {
          id: params.id
        })
      ],
      Files: () => [],
      NotFound: () => []
    })
  ],
  view: (h) => h.text("app")
})

describe("Router.prefetch", () => {
  it("adds a page's own reads to the declarer's requirements, even when the page provides them", () => {
    expect<Component.Requirements<typeof Declarer>>().type.toBe<
      Router.Router | GetPerson
    >()
    const mounted = TestHost.mount(Declarer, {}).pipe(
      Effect.provide(Router.memory({ routes: AppRoute })),
      Effect.provide(TestHost.layer()),
      Effect.scoped
    )
    // The page's provide can't satisfy the declarer: a compile error at mount.
    expect(Effect.runPromise).type.not.toBeCallableWith(mounted)
    expect(Effect.runPromise).type.toBeCallableWith(
      mounted.pipe(Effect.provide(GetPerson.layer))
    )
    // Hoisted to the declarer, it does.
    const Hoisted = Declarer.pipe(Component.provide(GetPerson.layer))
    expect<Component.Requirements<typeof Hoisted>>().type.toBe<Router.Router>()
    expect(Router.page(PersonPage, { id: 1 })).type.toBe<
      Router.Page<GetPerson>
    >()
    // Provided, it is still a component, and still names its queries.
    expect(
      Router.page(PersonPage.pipe(Component.provide(GetPerson.layer)), {
        id: 1
      })
    ).type.toBe<
      Router.Page<GetPerson>
    >()
    // For a union of components, each member's reads are kept.
    const Selected = Math.random() > 0.5 ? PersonPage : HomePage
    expect(Router.page(Selected, { id: 1 })).type.toBe<Router.Page<GetPerson>>()
    const Provided = Math.random() > 0.5
      ? PersonPage.pipe(Component.provide(GetPerson.layer))
      : HomePage
    expect(Router.page(Provided, { id: 1 })).type.toBe<Router.Page<GetPerson>>()
    // Declared, the union's reads join the declarer's requirements.
    const UnionDeclarer = Component.define({
      name: "UnionDeclarer",
      model: Schema.Struct({}),
      message: Schema.Never
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      subscriptions: () => [
        Router.prefetch(AppRoute, {
          Home: () => [],
          Person: ({ params }) => [Router.page(Selected, { id: params.id })],
          Files: () => [],
          NotFound: () => []
        })
      ],
      view: (h) => h.text("app")
    })
    expect<Component.Requirements<typeof UnionDeclarer>>().type.toBe<
      Router.Router | GetPerson
    >()
  })

  it("rejects a Mountable, whose erased Model hides the page's reads", () => {
    const Erased: Component.Mountable<
      { readonly id: number },
      never,
      GetPerson
    > = PersonPage
    expect(Router.page).type.not.toBeCallableWith(Erased, { id: 1 })
    class Badge extends Feature.Service<Badge>()("Badge", {
      props: Schema.Struct({}),
      events: Schema.Never
    }) {}
    expect(Router.page).type.not.toBeCallableWith(Badge)
    expect(Router.page).type.toBeCallableWith(PersonPage, { id: 1 })
    expect(Router.page).type.toBeCallableWith(
      PersonPage.pipe(Component.provide(GetPerson.layer)),
      { id: 1 }
    )
  })

  it("rejects an erased member of a union of components", () => {
    const Selected = Math.random() > 0.5 ? PersonPage : HomePage
    expect(Router.page).type.toBeCallableWith(Selected, { id: 1 })
    const Erased: Component.Mountable<
      { readonly id: number },
      never,
      GetPerson
    > = PersonPage
    const Mixed = Math.random() > 0.5 ? Erased : HomePage
    expect(Router.page).type.not.toBeCallableWith(Mixed, { id: 1 })
  })

  it("takes props like a component call, and a handler for every route", () => {
    expect(Router.page).type.toBeCallableWith(HomePage)
    expect(Router.page).type.not.toBeCallableWith(PersonPage)
    expect(Router.page).type.not.toBeCallableWith(PersonPage, { id: "1" })
    expect(Router.prefetch).type.not.toBeCallableWith(AppRoute, {
      Home: () => []
    })
    expect(Router.prefetch).type.toBeCallableWith(AppRoute.subset(["Home"]), {
      Home: () => []
    })
  })

  it("accepts a lazy page, preserves its props and queries, and rejects an erased lazy", () => {
    const LazyPerson = Component.lazy(
      "PersonPage",
      () => Promise.resolve(PersonPage)
    )
    const LazyProvided = Component.lazy(
      "PersonPage",
      () => Promise.resolve(PersonPage.pipe(Component.provide(GetPerson.layer)))
    )
    const LazyHome = Component.lazy("HomePage", () => Promise.resolve(HomePage))
    expect(Router.page(LazyPerson, { id: 1 })).type.toBe<
      Router.Page<GetPerson>
    >()
    expect(Router.page).type.not.toBeCallableWith(LazyPerson, { id: "1" })

    const Mixed = Math.random() > 0.5 ? LazyPerson : HomePage
    expect(Router.page(Mixed, { id: 1 })).type.toBe<Router.Page<GetPerson>>()
    expect(Router.page).type.not.toBeCallableWith(Mixed)
    const LazyUnion = Component.lazy(
      "Either",
      () => Promise.resolve(Math.random() > 0.5 ? PersonPage : HomePage)
    )
    expect(Router.page(LazyUnion, { id: 1 })).type.toBe<
      Router.Page<GetPerson>
    >()
    expect(Router.page).type.not.toBeCallableWith(LazyUnion)

    const Erased: Component.Lazy<
      { readonly id: number },
      never,
      GetPerson
    > = LazyPerson
    expect(Router.page).type.not.toBeCallableWith(Erased, { id: 1 })
    const ErasedLoad = Component.lazy(
      "PersonPage",
      () =>
        Promise.resolve(
          PersonPage as Component.Mountable<
            { readonly id: number },
            never,
            GetPerson
          >
        )
    )
    expect(Router.page).type.not.toBeCallableWith(ErasedLoad, { id: 1 })
    const Annotated: Component.Component<
      "PersonPage",
      { readonly id: number },
      any,
      never,
      never,
      GetPerson
    > = PersonPage
    expect(Router.page).type.not.toBeCallableWith(Annotated, { id: 1 })
    const AnnotatedLoad = Component.lazy("PersonPage", () => Promise.resolve(Annotated))
    expect(Router.page).type.not.toBeCallableWith(AnnotatedLoad, { id: 1 })

    const LazyDeclarer = Component.define({
      name: "LazyDeclarer",
      model: Schema.Struct({}),
      message: Schema.Never
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      subscriptions: () => [
        Router.prefetch(AppRoute.subset(["Home", "Person"]), {
          Home: () => [Router.page(LazyHome)],
          Person: ({ params }) => [Router.page(LazyProvided, { id: params.id })]
        })
      ],
      view: (h) => h.text("app")
    })
    expect<Component.Requirements<typeof LazyDeclarer>>().type.toBe<
      Router.Router | GetPerson
    >()
  })
})
