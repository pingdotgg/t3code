import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import type { Component, View } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlScene } from "effect/ui/html/testing"
import {
  formatTimeOfDay,
  TimeField,
  type TimeFieldEvents,
  type TimeFieldProps,
  TimeOfDay,
  timeOfDayParts
} from "effect/ui/kit"
import { Locator } from "effect/ui/testing"

type Parts = Component.Headless.Parts<typeof TimeField>
type H = View.Helper<never, TimeFieldProps> & View.Tags<Html.Elements, never>

const standIn = {
  elements: Html,
  view: (timeField: Parts, h: H) =>
    h.div(
      timeField.input(h.input.class("input")).attr(
        "placeholder",
        timeField.pattern
      )
    )
}

const input = Locator.attr("class", "input")
const hiddenInput = Locator.attr("type", "hidden")
const t = (text: string): TimeOfDay => TimeOfDay.make(text)
const committed = (time: string | null): TimeFieldEvents => ({
  _tag: "Committed",
  time: time === null ? null : t(time)
})
const quiet = (
  scene: { readonly current: { readonly emitted: ReadonlyArray<unknown> } }
) => assert.deepStrictEqual(scene.current.emitted, [])
const text = (
  scene: { readonly get: (locator: Locator.Locator) => Locator.Node }
) => scene.get(input).props?.value

describe("TimeField", () => {
  it("TimeOfDay has one spelling per time", () => {
    for (const valid of ["00:00", "09:30:15", "23:59:59"]) {
      assert.isTrue(Schema.is(TimeOfDay)(valid), valid)
    }
    // Zero seconds are spelled "09:30", as <input type="time"> submits them.
    for (
      const invalid of [
        "09:30:00",
        "9:30",
        "24:00",
        "09:60",
        "09:30:60",
        "09:30Z"
      ]
    ) {
      assert.isFalse(Schema.is(TimeOfDay)(invalid), invalid)
    }
    assert.deepStrictEqual(timeOfDayParts(t("09:30:15")), {
      hour: 9,
      minute: 30,
      second: 15
    })
  })

  it.effect("parses 12-hour and 24-hour text on blur and Enter, rejecting times that don't exist", () =>
    Effect.gen(function*() {
      const scene = yield* HtmlScene.make(
        TimeField,
        { value: null, locale: "en-US" },
        standIn
      )
      scene.type(input, "2:05 PM")
      quiet(scene)
      scene.blur(input).emitted(committed("14:05"))

      const shown = formatTimeOfDay(t("14:05"), { locale: "en-US" })
      assert.match(shown, /^2:05[ \u202f]PM$/)
      scene.props({ value: t("14:05"), locale: "en-US" })
      assert.strictEqual(text(scene), shown)

      for (
        const [typed, time] of [
          ["12:15 AM", "00:15"],
          ["12:15 pm", "12:15"],
          ["3:00\u202fPM", "15:00"],
          ["16:45", "16:45"]
        ]
      ) {
        scene.type(input, typed)
        scene.keydown(input, "Enter").emitted(committed(time))
      }

      for (const bad of ["0:30 PM", "13:00 PM", "25:00"]) {
        scene.type(input, bad)
        scene.keydown(input, "Enter")
        scene.blur(input)
        quiet(scene)
        assert.strictEqual(text(scene), shown)
      }

      scene.props({ value: t("14:05"), locale: "en-US", hourCycle: "h23" })
      assert.strictEqual(text(scene), "14:05")

      scene.type(input, "")
      scene.blur(input).emitted(committed(null))
    }))

  it.effect("reads back the text it displays in other locales", () =>
    Effect.gen(function*() {
      const scene = yield* HtmlScene.make(
        TimeField,
        { value: t("14:05"), locale: "fi-FI" },
        standIn
      )
      assert.strictEqual(text(scene), "14.05")
      scene.type(input, "9.30")
      scene.blur(input).emitted(committed("09:30"))

      // Korean puts the AM/PM label before the time.
      scene.props({ value: t("14:05"), locale: "ko-KR" })
      assert.strictEqual(text(scene), "오후 2:05")
      scene.type(input, "오전 9:30")
      scene.blur(input).emitted(committed("09:30"))

      // Egyptian Arabic uses Arabic-Indic digits.
      scene.props({ value: t("14:05"), locale: "ar-EG" })
      scene.type(input, "٣:١٠ م")
      scene.blur(input).emitted(committed("15:10"))
    }))

  it.effect("shows and accepts seconds only with seconds, keeping hidden seconds until the user edits", () =>
    Effect.gen(function*() {
      const scene = yield* HtmlScene.make(
        TimeField,
        { value: t("14:05:09"), locale: "en-GB", name: "at" },
        standIn
      )
      assert.strictEqual(text(scene), "14:05")
      assert.strictEqual(scene.get(input).attrs?.placeholder, "hh:mm")
      assert.deepInclude(scene.get(hiddenInput).attrs, {
        name: "at",
        value: "14:05:09"
      })
      scene.blur(input)
      quiet(scene)

      scene.type(input, "14:06:30")
      scene.blur(input)
      quiet(scene)
      scene.type(input, "14:06")
      scene.blur(input).emitted(committed("14:06"))

      scene.props({ value: t("14:05:09"), locale: "en-GB", seconds: true })
      assert.strictEqual(text(scene), "14:05:09")
      assert.strictEqual(scene.get(input).attrs?.placeholder, "hh:mm:ss")
      scene.type(input, "14:06:30")
      scene.blur(input).emitted(committed("14:06:30"))
      scene.type(input, "14:07:00")
      scene.blur(input).emitted(committed("14:07"))
    }))
})
