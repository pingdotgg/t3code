import { type Component, UiSchema, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Dialog, DialogTrigger, type DialogTriggerPress } from "effect/ui/kit"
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
type DialogElement = Html.Element<
  Msg,
  never,
  Html.EventsOf<"div">,
  HTMLDivElement,
  "div"
>
type Div = Html.Element<Msg, never, Html.EventsOf<"div">, HTMLDivElement, "div">
type H2 = Html.Element<
  Msg,
  never,
  Html.EventsOf<"h2">,
  HTMLHeadingElement,
  "h2"
>
type P = Html.Element<Msg, never, Html.EventsOf<"p">, HTMLParagraphElement, "p">
type Input = Html.VoidElement<
  Msg,
  never,
  Html.EventsOf<"input">,
  HTMLInputElement,
  "input"
>

declare const h: View.Helper<Msg, unknown> & View.Tags<Html.Elements, Msg>

describe("Dialog", () => {
  it("needs nothing: its read of a dialog above it is optional", () => {
    expect<Component.Headless.Requirements<typeof Dialog>>().type.toBe<never>()
  })

  it("each part returns the builder it was given, and the portal and backdrop may draw nothing", () => {
    Dialog(h, {
      props: { open: false },
      view: (dialog) => {
        const trigger = dialog.trigger(
          h.button.class("open").on("click", Msg.Clicked())
        )
        expect(trigger).type.toBe<Button>()
        expect(dialog.portal(h.div)).type.toBe<DialogElement | undefined>()
        expect(dialog.backdrop(h.div)).type.toBe<Div | undefined>()
        expect(dialog.viewport(h.div)).type.toBe<Div>()
        expect(dialog.popup(h.div)).type.toBe<Div>()
        expect(dialog.title(h.h2)).type.toBe<H2>()
        expect(dialog.description(h.p)).type.toBe<P>()
        expect(dialog.close(h.button)).type.toBe<Button>()
        expect(dialog.initialFocus(h.input)).type.toBe<Input>()
        expect(dialog.finalFocus(h.button)).type.toBe<Button>()
        expect(dialog.transitionStatus).type.toBe<
          "starting" | "ending" | null
        >()
        expect(dialog.openMethod).type.toBe<
          "mouse" | "touch" | "pen" | "keyboard" | null
        >()

        expect(dialog.trigger).type.not.toBeCallableWith(h.div)
        expect(dialog.portal).type.not.toBeCallableWith(h.dialog)
        expect(dialog.backdrop).type.not.toBeCallableWith(h.span)
        expect(dialog.viewport).type.not.toBeCallableWith(h.span)
        expect(dialog.popup).type.not.toBeCallableWith(h.span)
        expect(dialog.title).type.not.toBeCallableWith(h.p)
        expect(dialog.description).type.not.toBeCallableWith(h.div)
        expect(dialog.close).type.not.toBeCallableWith(h.a)
        return h.div(
          trigger.children("Open"),
          dialog.portal(h.div)?.children(dialog.popup(h.div))
        )
      }
    })
  })

  it("open is required, and the events carry their payloads", () => {
    const view = () => h.button
    expect(Dialog).type.not.toBeCallableWith(h, { props: {}, view })
    expect(Dialog).type.not.toBeCallableWith(h, {
      props: { open: true, openMethod: "stylus" },
      view
    })
    Dialog(h, {
      props: {
        open: true,
        modal: "trap-focus",
        id: "settings",
        openMethod: "touch",
        holdExit: false
      },
      onEmit: {
        RequestedOpen: ({ triggerId }) => {
          expect(triggerId).type.toBe<string | null>()
          return Msg.Clicked()
        },
        RequestedClose: ({ reason }) => {
          expect(reason).type.toBe<
            | "trigger-press"
            | "outside-press"
            | "escape-key"
            | "close-press"
            | "focus-out"
            | "close-watcher"
          >()
          return undefined
        },
        Settled: () => undefined
      },
      view
    })
  })
})

describe("DialogTrigger", () => {
  it("returns the button it was given, and its press has the caller's message type", () => {
    expect(DialogTrigger(h, { props: { open: false }, onPress: Msg.Clicked() }))
      .type.toBe<Button>()
    expect(DialogTrigger).type.not.toBeCallableWith(h, {
      props: { open: false },
      onPress: "other"
    })
    expect(DialogTrigger).type.not.toBeCallableWith(h, {
      element: h.div,
      props: { open: false }
    })
    DialogTrigger(h, { props: { open: false } })
  })

  it("accepts a press callback and a string popupId", () => {
    DialogTrigger(h, {
      props: { open: true, popupId: "settings" },
      onPress: (press) => {
        expect(press).type.toBe<DialogTriggerPress>()
        expect(press.method).type.toBe<"mouse" | "touch" | "pen" | "keyboard">()
        expect(press.triggerId).type.toBe<string | null>()
        return Msg.Clicked()
      }
    })
    expect(DialogTrigger).type.not.toBeCallableWith(h, {
      props: { open: false },
      onPress: () => "other"
    })
    expect(DialogTrigger).type.not.toBeCallableWith(h, {
      props: { open: false, popupId: 1 }
    })
  })
})
