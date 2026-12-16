import { Schema } from "effect"
import { UiSchema, View } from "effect/ui"
import { Html } from "effect/ui/html"
import { makeSelect, TimeField, TimeOfDay } from "effect/ui/kit"
import { describe, expect, it } from "tstyche"

const Msg = UiSchema.TaggedEnum({
  CommittedTime: { time: Schema.NullOr(TimeOfDay) }
})
type Msg = typeof Msg.Type

const h = View.makeHelper<Msg, {}, Html.Elements>({}, Html)

describe("TimeField", () => {
  it("takes and emits a TimeOfDay or null, not a plain string", () => {
    TimeField(h, {
      props: {
        value: TimeOfDay.make("09:30"),
        hourCycle: "h12",
        seconds: true
      },
      onEmit: {
        Committed: (event) => {
          expect(event.time).type.toBe<TimeOfDay | null>()
          return Msg.CommittedTime({ time: event.time })
        }
      },
      view: (timeField) => {
        expect(timeField.value).type.toBe<TimeOfDay | null>()
        return timeField.input(h.input)
      }
    })
    expect(TimeField).type.not.toBeCallableWith(h, {
      props: { value: "09:30" },
      view: () => h.div
    })
  })

  it("is a Select value codec", () => {
    makeSelect({ value: TimeOfDay })
  })
})
