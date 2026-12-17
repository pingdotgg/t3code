import { Schema } from "effect"
import { type Component, UiSchema, View } from "effect/ui"
import { Html } from "effect/ui/html"
import { Field, makeSelect, Select, type SelectEvents, type SelectValue } from "effect/ui/kit"
import { describe, expect, it } from "tstyche"

const Msg = UiSchema.TaggedEnum({ Clicked: {} })
type Msg = typeof Msg.Type

type Button = Html.Element<
  Msg,
  never,
  Html.EventsOf<"button">,
  HTMLButtonElement,
  "button"
>
type Div = Html.Element<Msg, never, Html.EventsOf<"div">, HTMLDivElement, "div">
type Span = Html.Element<
  Msg,
  never,
  Html.EventsOf<"span">,
  HTMLSpanElement,
  "span"
>

const items = [{ value: "light", label: "Light" }]

describe("Select", () => {
  it("needs no service", () => {
    expect<Component.Headless.Requirements<typeof Select>>().type.toBe<never>()
  })

  it("picks a string, the strings of a multiple select, or nothing", () => {
    expect<Extract<SelectEvents, { readonly _tag: "Picked" }>["value"]>().type
      .toBe<SelectValue>()
    expect<SelectValue>().type.toBe<string | ReadonlyArray<string> | null>()
  })

  it("each part returns the builder it was given, and the parts that can hide return undefined too", () => {
    Html.component({
      name: "App",
      model: Schema.Null,
      message: Msg
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) =>
        Select(h, {
          key: "s",
          props: { open: false, items },
          view: (select) => {
            expect(select.trigger(h.button.on("click", Msg.Clicked()))).type
              .toBe<
                Button
              >()
            expect(select.value(h.span)).type.toBe<Span>()
            expect(select.label(h.div)).type.toBe<Div>()
            expect(select.positioner(h.div)).type.toBe<Div>()
            expect(select.popup(h.div)).type.toBe<Div>()
            expect(select.item({ element: h.div, value: "light" })).type.toBe<
              Div
            >()
            expect(select.group({ element: h.div, group: "all" })).type.toBe<
              Div
            >()
            expect(select.arrow(h.div)).type.toBe<Div | undefined>()
            expect(select.itemIndicator({ element: h.span, value: "light" }))
              .type.toBe<Span | undefined>()
            expect(
              select.itemIndicator({
                element: h.span,
                value: "light",
                keepMounted: true
              })
            ).type.toBe<
              Span | undefined
            >()
            expect(select.scrollUpArrow({ element: h.div, keepMounted: true }))
              .type.toBe<Div | undefined>()
            expect(select.finalFocus(h.button)).type.toBe<Button>()
            return select.trigger(h.button)
          }
        })
    })
  })

  it("the trigger takes only a button, and an item needs its value", () => {
    Html.component({
      name: "App",
      model: Schema.Null,
      message: Msg
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) =>
        Select(h, {
          key: "s",
          props: { open: false, items },
          view: (select) => {
            expect(select.trigger).type.not.toBeCallableWith(h.a)
            expect(select.positioner).type.not.toBeCallableWith(h.span)
            expect(select.item).type.not.toBeCallableWith({ element: h.div })
            expect(select.item).type.not.toBeCallableWith(h.div, "light")
            expect(select.scrollUpArrow).type.not.toBeCallableWith(h.div)
            return select.trigger(h.button)
          }
        })
    })
  })

  it("draws its trigger with a field's member, inside the field's focusWithin", () => {
    Html.component({
      name: "App",
      model: Schema.Null,
      message: Msg
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) =>
        Field(h, {
          props: {},
          view: (field) =>
            Select(h, {
              key: "s",
              props: { open: false, items },
              view: (select) =>
                field.focusWithin(h.div).children(
                  select.trigger(field.member(h.button)),
                  select.positioner(h.div)
                )
            })
        })
    })
  })

  it("requires open and items", () => {
    Html.component({
      name: "App",
      model: Schema.Null,
      message: Msg
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) => {
        Select(h, {
          key: "s",
          // @ts-expect-error Property 'items' is missing
          props: { open: false },
          view: (select) => select.trigger(h.button)
        })
        return h.div
      }
    })
  })

  it("makeSelect types the items, highlighted and Picked with its schema", () => {
    const Theme = Schema.Literals(["light", "dark"])
    const ThemeMsg = UiSchema.TaggedEnum({
      PickedTheme: {
        theme: Schema.NullOr(Schema.Union([Theme, Schema.Array(Theme)]))
      }
    })
    const h = View.makeHelper<typeof ThemeMsg.Type, {}, Html.Elements>(
      {},
      Html
    )
    const ThemeSelect = makeSelect({ value: Theme })
    const items = Theme.literals.map((value) => ({ value, label: value }))
    ThemeSelect(h, {
      props: { open: false, value: "light", items },
      onEmit: {
        Picked: ({ value }) => ThemeMsg.PickedTheme({ theme: value }),
        RequestedOpen: () => undefined,
        RequestedClose: () => undefined,
        Settled: () => undefined
      },
      view: (select) => {
        expect(select.highlighted).type.toBe<"light" | "dark" | null>()
        return select.trigger(h.button)
      }
    })
    expect(ThemeSelect).type.not.toBeCallableWith(h, {
      props: { open: false, items: [{ value: "sepia", label: "Sepia" }] },
      view: () => h.div
    })
  })
})
