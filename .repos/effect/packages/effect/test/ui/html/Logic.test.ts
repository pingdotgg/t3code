import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, Head, Query, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html"
import { HtmlPlay } from "effect/ui/html/testing"
import { Locator, Story, TestHost } from "effect/ui/testing"

const Line = Schema.Struct({
  sku: Schema.String,
  quantity: Schema.Number,
  stock: Schema.Number
})
const tea = { sku: "tea", quantity: 1, stock: 3 }

const CartMessage = UiSchema.TaggedEnum({
  ChangedQuantity: { sku: Schema.String, quantity: Schema.Number },
  RequestedPlace: {},
  FailedPlaceOrder: { reason: Schema.String }
})

class PlaceOrder extends Command.Service<PlaceOrder>()("test/logic/PlaceOrder", {
  args: { lines: Schema.Array(Line) },
  success: CartMessage,
  invalidates: () => []
}) {
  static readonly layer = this.toLayer(() => Effect.succeed(CartMessage.FailedPlaceOrder({ reason: "Sold out" })))
}

const CartDef = Component.define({
  name: "Cart",
  props: Schema.Struct({ lines: Schema.Array(Line) }),
  model: Schema.Struct({
    lines: Schema.Array(Line),
    placing: Schema.Boolean,
    error: Schema.NullOr(Schema.String)
  }),
  message: CartMessage,
  // A whole new Model, so a host's fields must survive it.
  restore: (model) => ({ lines: model.lines, placing: false, error: null })
})

// No host import: a quantity is clamped to stock, and one order is in flight at a time.
const CartLogic = CartDef.logic({
  init: ($) => ({ lines: $.props.lines, placing: false, error: null }),
  update: {
    ChangedQuantity: ($, { quantity, sku }) =>
      $.evolve({
        lines: (lines) =>
          lines.map((line) =>
            line.sku === sku
              ? { ...line, quantity: Math.min(line.stock, quantity) }
              : line
          )
      }),
    RequestedPlace: ($) =>
      $.model.placing
        ? $.model
        : $.evolve({ placing: true }).run(
          PlaceOrder.make({ lines: $.model.lines })
        ),
    // A whole new Model, so a host's fields must survive it.
    FailedPlaceOrder: ($, { reason }) => ({
      lines: $.model.lines,
      placing: false,
      error: reason
    })
  },
  subscriptions: (
    { model }
  ) => [model.placing && Subscription.make("placing", 0, () => Stream.never)],
  head: ({ model }) => [Head.title(`Cart (${model.lines.length})`)]
})

const WebMessage = UiSchema.TaggedEnum({ PressedEscape: {}, ToggledHelp: {} })
const PlaceButton = Html.ref("Cart.place", "button")
const ErrorBox = Html.ref("Cart.error", "p")

const WebCart = Html.component(CartLogic, {
  message: WebMessage,
  model: Schema.Struct({ helpOpen: Schema.Boolean })
}).make({
  init: ($) =>
    $.set({ helpOpen: false }).run(
      HtmlCommand.focus(PlaceButton, () => Component.noop)
    ),
  update: {
    FailedPlaceOrder: ($) => $.run(HtmlCommand.focus(ErrorBox, () => Component.noop)),
    PressedEscape: ($) => $.evolve({ error: null, helpOpen: false }),
    ToggledHelp: ($) => $.evolve({ helpOpen: (open) => !open })
  },
  subscriptions: ({ model }) => [
    (model.error !== null || model.helpOpen) &&
    HtmlSubscription.onDocument(
      "keydown",
      ({ key }) => key === "Escape" ? WebMessage.PressedEscape() : undefined
    )
  ],
  view: (h, model) =>
    h.div(
      h.button.ref(PlaceButton).on("click", CartMessage.RequestedPlace())
        .children("Place"),
      h.button.on("click", WebMessage.ToggledHelp()).children("Help"),
      model.helpOpen && h.p("Help text"),
      model.error !== null &&
        h.p.ref(ErrorBox).attr("tabindex", "-1").children(model.error)
    )
})

class GetName extends Query.Service<GetName>()("test/logic/GetName", {
  args: { id: Schema.String },
  success: Schema.String,
  error: Schema.Never,
  staleTime: "1 minute"
}) {
  static readonly layer = this.toLayer(({ id }) => Effect.succeed(`Ada ${id}`))
}

describe("Definition.logic", () => {
  it.effect("tests the logic alone, with no host", () =>
    Effect.gen(function*() {
      const story = yield* Story.make(CartLogic, { lines: [tea] })
      story.send(CartMessage.ChangedQuantity({ sku: "tea", quantity: 9 }))
      assert.strictEqual(story.model.lines[0].quantity, 3)
      story.send(CartMessage.RequestedPlace())
        .resolve(
          PlaceOrder,
          CartMessage.FailedPlaceOrder({ reason: "Sold out" })
        )
      assert.strictEqual(story.model.error, "Sold out")
      assert.deepStrictEqual(Story.head(story.current), [
        Head.title("Cart (1)")
      ])
    }))

  it.effect("a host adds Model fields, a mount command, its own messages and a command after a shared handler", () =>
    Effect.gen(function*() {
      const play = yield* HtmlPlay.make(WebCart, { lines: [tea] })
      yield* play.expect(Locator.text("Place")).toBeFocused()
      yield* play.click("Help")
      yield* play.press("Escape")
      yield* play.expect(Locator.text("Help text")).toBeAbsent()
      yield* play.click("Place")
      yield* play.expect(Locator.text("Sold out")).toBeFocused()
      assert.deepStrictEqual(play.root.model(), {
        lines: [tea],
        placing: false,
        error: "Sold out",
        helpOpen: false
      })
      assert.deepStrictEqual(
        WebCart.definition.restore &&
          WebCart.definition.restore(play.root.model(), { lines: [tea] }),
        { lines: [tea], placing: false, error: null, helpOpen: false }
      )
      yield* play.press("Escape")
      yield* play.expect(Locator.text("Sold out")).toBeAbsent()
    }).pipe(Effect.provide(Layer.merge(TestHost.layer(), PlaceOrder.layer))))

  it.effect("a hosted logic keeps its query, slot and event under a parent", () =>
    Effect.gen(function*() {
      const ProfileMessage = UiSchema.TaggedEnum({ ClickedSave: {} })
      const ProfileEvents = UiSchema.TaggedEnum({
        Saved: { text: Schema.String }
      })
      const ProfileLogic = Component.define({
        name: "Profile",
        props: Schema.Struct({ id: Schema.String }),
        model: Schema.Null,
        message: ProfileMessage,
        events: ProfileEvents,
        queries: {
          name: { query: GetName, args: ({ props }) => ({ id: props.id }) }
        },
        slots: ["footer"]
      }).logic({
        init: () => null,
        update: ($) =>
          $.emit(ProfileEvents.Saved({
            text: AsyncResult.isSuccess($.queries.name)
              ? $.queries.name.value
              : ""
          }))
      })
      const Profile = Html.component(ProfileLogic).make({
        view: (h) =>
          h.div(
            h.button.on("click", ProfileMessage.ClickedSave()).children(
              AsyncResult.isSuccess(h.queries.name) ? h.queries.name.value : "…"
            ),
            h.slots.footer
          )
      })

      const PageMessage = UiSchema.TaggedEnum({
        Saved: { text: Schema.String }
      })
      const Page = Html.component({
        name: "Page",
        model: Schema.String,
        message: PageMessage
      }).make({
        init: () => "",
        update: (_, { text }) => text,
        view: (h, saved) =>
          Profile(h, {
            key: "profile",
            props: { id: "1" },
            slots: { footer: h.p(`saved: ${saved}`) },
            onEmit: { Saved: ({ text }) => PageMessage.Saved({ text }) }
          })
      })

      const root = yield* TestHost.mount(Page, {})
      yield* TestHost.settle
      Locator.fire(root.get(Locator.text("Ada 1")), "click")
      yield* TestHost.settle
      assert.strictEqual(root.text(), "Ada 1saved: Ada 1")
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(TestHost.layer(), GetName.layer))
    ))

  it.effect("a host's update function runs after the logic's, and the host keeps only its declared fields", () =>
    Effect.gen(function*() {
      const NoteMessage = UiSchema.TaggedEnum({ Saved: {} })
      const NoteLogic = Component.define({
        name: "Note",
        model: Schema.Struct({
          saves: Schema.Number,
          draft: Schema.optionalKey(Schema.String)
        }),
        message: NoteMessage
      }).logic({
        init: () => ({ saves: 0, draft: "" }),
        // A whole new Model without `draft`, which clears it.
        update: { Saved: ($) => ({ saves: $.model.saves + 1 }) }
      })
      const Note = Html.component(NoteLogic, {
        model: Schema.Struct({
          open: Schema.Boolean,
          selection: Schema.UndefinedOr(Schema.String)
        })
      }).make({
        // `saves` isn't the host's, so it's left out. `selection` is, though `undefined`.
        init: () => ({ open: false, selection: undefined, saves: 9 }),
        // Sees the logic's new count.
        update: ($) => $.evolve({ open: $.model.saves > 0 }),
        view: (h) => h.p("")
      })
      const story = yield* Story.make(Note, {})
      assert.deepStrictEqual(story.model, {
        saves: 0,
        draft: "",
        open: false,
        selection: undefined
      })
      story.send(NoteMessage.Saved())
      assert.deepStrictEqual(story.model, {
        saves: 1,
        open: true,
        selection: undefined
      })
    }))

  it.effect("a host's fields come only from the host, a record runs only its own handlers, and a Class Model takes no fields", () =>
    Effect.gen(function*() {
      // A tag that names an inherited method of a record.
      const Legacy = Schema.TaggedStruct("toString", {})
      const LegacyLogic = Component.define({
        name: "Legacy",
        model: Schema.Struct({ count: Schema.Number }),
        message: Legacy
      }).logic({
        // Each returns an `open` its Schema doesn't declare.
        init: () => ({ count: 0, open: "legacy" }),
        update: ($) => ({ count: $.model.count + 1, open: "legacy" })
      })
      const Closed = UiSchema.TaggedEnum({ Closed: {} })
      const Host = Html.component(LegacyLogic, {
        message: Closed,
        model: Schema.Struct({ open: Schema.Boolean })
      }).make({
        init: () => ({ open: false }),
        // The types reject a record beside a "toString" tag, since every object has one. JavaScript doesn't.
        update: {
          Closed: ($: { readonly model: unknown }) => $.model
        } as never,
        view: (h) => h.p("")
      })
      const story = yield* Story.make(Host, {})
      assert.deepStrictEqual(story.model, { count: 0, open: false })
      story.send(Legacy.make({}))
      assert.deepStrictEqual(story.model, { count: 1, open: false })

      class Totals extends Schema.Class<Totals>("Totals")({ n: Schema.Number }) {
        total() {
          return this.n
        }
      }
      const TotalsLogic = Component.define({
        name: "Totals",
        model: Totals,
        message: Closed
      }).logic({
        init: () => new Totals({ n: 0 }),
        update: { Closed: ($) => $.model }
      })
      assert.throws(() =>
        Html.component(TotalsLogic, {
          model: Schema.Struct({ open: Schema.Boolean })
        }).make({
          init: () => ({ open: false }),
          view: (h) => h.p("")
        })
      )
      // A Record has an `Objects` AST but no `fields`.
      const CountsLogic = Component.define({
        name: "Counts",
        model: Schema.Record(Schema.Literal("count"), Schema.Number),
        message: Closed
      }).logic({
        init: () => ({ count: 0 }),
        update: { Closed: ($) => $.model }
      })
      assert.throws(() =>
        Html.component(CountsLogic, {
          model: Schema.Struct({ open: Schema.Boolean })
        }).make({
          init: () => ({ open: false }),
          view: (h) => h.p("")
        })
      )
    }))

  it("a hosted Model keeps the checks of the logic's Struct and the host's", () => {
    const Closed = UiSchema.TaggedEnum({ Closed: {} })
    const CheckedLogic = Component.define({
      name: "Checked",
      model: Schema.Struct({ n: Schema.Number }).check(
        Schema.makeFilter((model) => model.n >= 0)
      ),
      message: Closed
    }).logic({ init: () => ({ n: 0 }), update: { Closed: ($) => $.model } })
    const Host = Html.component(CheckedLogic, {
      model: Schema.Struct({ open: Schema.Boolean }).check(
        Schema.makeFilter((model) => model.open)
      )
    }).make({ init: () => ({ open: true }), view: (h) => h.p("") })
    const is = Schema.is(Host.definition.model)
    assert.isTrue(is({ n: 0, open: true }))
    assert.isFalse(is({ n: -1, open: true }))
    assert.isFalse(is({ n: 0, open: false }))
  })
})
