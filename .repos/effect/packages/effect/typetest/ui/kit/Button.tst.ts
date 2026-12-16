import { Context, Schema } from "effect"
import { UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, type ButtonElement } from "effect/ui/kit"
import { describe, expect, it } from "tstyche"

class Clock extends Context.Service<Clock, {}>()("Clock") {}

const Msg = UiSchema.TaggedEnum({ PressedSave: {} })
const Other = UiSchema.TaggedEnum({ PressedOther: {} })

declare const needsClock: View.Child<never, Clock>

describe("Button", () => {
  it("returns a button of the caller's message type, whose chained children keep their requirements", () => {
    Html.component({
      name: "App",
      model: Schema.Null,
      message: Msg
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) => {
        const save = Msg.PressedSave()
        expect(Button(h, { onPress: save })).type.toBe<
          ButtonElement<typeof Msg.Type>
        >()
        expect(Button(h, { onPress: save }).children("Save", needsClock)).type
          .toBe<
            ButtonElement<typeof Msg.Type, Clock>
          >()
        expect(Button).type.not.toBeCallableWith(h, { element: h.span })
        expect(Button).type.not.toBeCallableWith(h, {
          onPress: Other.PressedOther()
        })
        expect(Button).type.not.toBeCallableWith(h, { children: ["Save"] })
        return Button(h, { onPress: save }).children("Save")
      }
    })
  })
})
