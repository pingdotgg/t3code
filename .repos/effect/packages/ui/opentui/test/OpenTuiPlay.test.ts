import { OpenTui, OpenTuiCommand, OpenTuiSubscription } from "@effect/ui-opentui"
import { OpenTuiPlay, OpenTuiTest, TestOpenTuiEvents } from "@effect/ui-opentui/testing"
import { assert, describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Case, Locator, TestHost } from "effect/ui/testing"

const Logged = UiSchema.TaggedEnum({
  Logged: { entry: Schema.String },
  Changed: { value: Schema.String },
  Focused: { target: Schema.String }
})
const log = (entry: string) => Logged.Logged({ entry })

const Log = Schema.Struct({
  log: Schema.Array(Schema.String),
  value: Schema.String,
  target: Schema.String
})

const logged = (
  { model }: { readonly model: typeof Log.Type },
  message: typeof Logged.Type
): typeof Log.Type =>
  Logged.match(message, {
    Logged: ({ entry }) => ({ ...model, log: [...model.log, entry] }),
    Changed: ({ value }) => ({
      ...model,
      value,
      log: [...model.log, `value ${value}`]
    }),
    Focused: ({ target }) => ({ ...model, target })
  })

const init = () => ({ log: [], value: "", target: "" })

const play = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.scoped, Effect.provide(TestHost.layer()))

const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(
    Effect.exit(play(effect)),
    (exit) =>
      Exit.isFailure(exit)
        ? (Cause.squash(exit.cause) as Error).message
        : "succeeded"
  )

// A global listener that cancels "x", and a keydown handler on the focused
// input that cancels "x" and "z": the terminal's routing, end to end. The
// keydown never sees "x", because the global listener runs first.
const Keys = OpenTui.component({
  name: "Keys",
  model: Log,
  message: Logged
}).make({
  init,
  update: logged,
  subscriptions: () => [
    OpenTuiSubscription.onKeyPress(
      ({ editable, key }) => key === "x" ? log(`press x editable=${editable}`) : undefined,
      { preventDefault: true }
    )
  ],
  view: (h, model) =>
    h.box.style({ flexDirection: "column", width: 30 }).children(
      h.input.style({ width: 20 }).value(model.value).focused(true)
        .on("input", ({ value }) => Logged.Changed({ value }))
        .on(
          "keydown",
          ({ key }) => key === "x" || key === "z" ? log(`keydown ${key}`) : undefined,
          { preventDefault: true }
        ),
      h.text(`val=${model.value}`)
    )
})

// Boxes at known places, so the real renderer can be clicked by coordinates.
const at = (left: number) => ({ position: "absolute", left, top: 0, width: 10, height: 3 }) as const

const Clicks = OpenTui.component({
  name: "Clicks",
  model: Log,
  message: Logged
}).make({
  init,
  update: logged,
  view: (h) =>
    h.box.style({ width: 60, height: 5 }).children(
      h.box.style({ ...at(0), focusable: true })
        .on("mousedown", log("down A"))
        .on("mouseup", log("up A"))
        .on("focus", log("focus A"))
        .on("blur", log("blur A"))
        .children(h.text("A")),
      h.box.style({ ...at(20), focusable: true })
        .on("mouseup", log("up B"))
        .on("focus", log("focus B"))
        .on("blur", log("blur B"))
        .children(
          h.box.style({ width: 10, height: 3 })
            .on("mousedown", log("down C"))
            .children(h.text("C"))
        ),
      h.box.style({ ...at(40), focusable: true })
        .on("mousedown", log("down D"), { preventDefault: true })
        .on("focus", log("focus D"))
        .children(h.text("D"))
    )
})

// An input whose focus handler removes it, inside a box that hears releases.
const Vanishing = OpenTui.component({
  name: "Vanishing",
  model: Log,
  message: Logged
}).make({
  init,
  update: logged,
  view: (h, model) =>
    h.box.style({ width: 20, height: 5 }).on("mouseup", log("up box"))
      .children(
        model.log.includes("focus input")
          ? h.text("gone")
          : h.input.style({ width: 10 })
            .on("focus", log("focus input"))
            .on("mouseup", log("up input"))
      )
})

const probedTags = [
  "input",
  "textarea",
  "select",
  "tabSelect",
  "scrollbox",
  "box",
  "focusable box",
  "text"
] as const

// One element of `tag` at the origin, inside a box that hears every press.
// Not a slider: it takes the press itself, a widget behaviour the Play
// doesn't simulate.
const Probe = (tag: typeof probedTags[number]) =>
  OpenTui.component({
    name: "Probe",
    model: Log,
    message: Logged
  }).make({
    init,
    update: logged,
    view: (h) => {
      const options = [{ name: "One", description: "" }]
      const style = {
        position: "absolute",
        left: 0,
        top: 0,
        width: 10,
        height: 3
      } as const
      const element = tag === "input"
        ? h.input.style(style)
        : tag === "textarea"
        ? h.textarea.style(style)
        : tag === "select"
        ? h.select.style(style).options(options)
        : tag === "tabSelect"
        ? h.tabSelect.style(style).options(options)
        : tag === "scrollbox"
        ? h.scrollbox.style(style).children(h.text("in"))
        : tag === "focusable box"
        ? h.box.style({ ...style, focusable: true }).children(h.text("in"))
        : tag === "box"
        ? h.box.style(style).children(h.text("in"))
        : h.text.style(style).children("in")
      return h.box.style({ width: 20, height: 5 })
        .on("mousedown", log("down"))
        .children(
          (element as ReturnType<typeof h.box.style>).on(
            "focus",
            log(`focus ${tag}`)
          )
        )
    }
  })

const Fields = OpenTui.component({
  name: "Fields",
  model: Schema.Struct({
    digits: Schema.String,
    notes: Schema.String,
    index: Schema.Number,
    focusTarget: Schema.String,
    log: Schema.Array(Schema.String)
  }),
  message: UiSchema.TaggedEnum({
    UpdatedInput: { value: Schema.String },
    UpdatedArea: { value: Schema.String },
    ChangedSelect: { index: Schema.Number },
    Focus: { target: Schema.String },
    Logged: { entry: Schema.String }
  })
}).make({
  init: () => ({
    digits: "12",
    notes: "ok",
    index: 1,
    focusTarget: "input",
    log: []
  }),
  update: {
    UpdatedInput: ($, { value }) => /^\d*$/.test(value) ? $.evolve({ digits: value }) : $.model,
    UpdatedArea: ($, { value }) => value.includes("!") ? $.model : $.evolve({ notes: value }),
    ChangedSelect: ($, { index }) => index === 2 ? $.model : $.evolve({ index }),
    Focus: ($, { target }) => $.evolve({ focusTarget: target }),
    Logged: ($, { entry }) => $.evolve({ log: (list) => [...list, entry] })
  },
  view: (h, model) => {
    const logged = (entry: string) => ({ _tag: "Logged", entry }) as const
    const input = h.input.style({ width: 20 }).value(model.digits)
      .focused(model.focusTarget === "input")
      .on("input", ({ value }) => ({ _tag: "UpdatedInput", value }) as const)
      .on("focus", logged("focus input"))
      .on("blur", logged("blur input"))
    const area = h.textarea.style({ width: 20, height: 3 }).value(model.notes)
      .focused(model.focusTarget === "textarea")
      .on("input", ({ value }) => ({ _tag: "UpdatedArea", value }) as const)
      .on("focus", logged("focus textarea"))
      .on("blur", logged("blur textarea"))
    const select = h.select.style({ width: 20, height: 6 }).options([
      { name: "One", description: "first" },
      { name: "Two", description: "second" },
      { name: "Locked", description: "rejected" }
    ]).selectedIndex(model.index)
      .focused(model.focusTarget === "select")
      .on(
        "selectionChanged",
        ({ index }) => ({ _tag: "ChangedSelect", index }) as const
      )
    return h.box.style({ flexDirection: "column", width: 30, height: 12 })
      .children(input, area, select)
  }
})

describe("OpenTuiPlay", () => {
  describe("on TestHost", () => {
    it.effect("reads the value and option the Model kept", () =>
      play(Effect.gen(function*() {
        const form = yield* OpenTuiPlay.make(Fields, {})
        yield* form.type("a3")
        yield* form.expect(Locator.tag("input")).toHaveValue("123")
        yield* form.select(Locator.tag("select"), 2)
        yield* form.expect(Locator.tag("select")).toHaveSelectedIndex(1)
        yield* form.select(Locator.tag("select"), 0)
        yield* form.expect(Locator.tag("select")).toHaveSelectedIndex(0)
      })))

    it.effect("focuses only on a left press", () =>
      play(Effect.gen(function*() {
        const clicks = yield* OpenTuiPlay.make(Clicks, {})
        yield* clicks.click("A", { button: 2 })
        assert.deepStrictEqual(clicks.root.model()?.log, ["down A", "up A"])
      })))

    it.effect("moves focus for OpenTuiCommand.focus and blur, and records them beside TestOpenTuiEvents", () =>
      Effect.gen(function*() {
        const Ref = OpenTui.ref("Area", "textarea")
        const Message = UiSchema.TaggedEnum({
          Focus: {},
          Blur: {},
          Logged: { entry: Schema.String },
          Done: {}
        })
        const App = OpenTui.component({
          name: "Commands",
          model: Schema.Struct({ log: Schema.Array(Schema.String) }),
          message: Message
        }).make({
          init: () => ({ log: [] }),
          update: {
            Focus: ($) => $.run(OpenTuiCommand.focus(Ref, () => Message.Done())),
            Blur: ($) => $.run(OpenTuiCommand.blur(Ref, () => Message.Done())),
            Logged: ($, { entry }) => $.evolve({ log: (list) => [...list, entry] }),
            Done: ($) => $.model
          },
          view: (h) =>
            h.textarea.ref(Ref)
              .on("focus", Message.Logged({ entry: "focus" }))
              .on("blur", Message.Logged({ entry: "blur" }))
        })
        const app = yield* OpenTuiPlay.make(App, {})
        app.root.send(Message.Focus())
        yield* app.expect(Locator.tag("textarea")).toBeFocused()
        app.root.send(Message.Blur())
        yield* app.expect(Locator.tag("textarea")).toBeFocused(false)
        assert.deepStrictEqual(app.root.model()?.log, ["focus", "blur"])
        const recorder = yield* TestOpenTuiEvents.TestOpenTuiHost
        assert.deepStrictEqual(recorder.actions.map((action) => action._tag), [
          "Focus",
          "Blur"
        ])
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(TestHost.layer(), TestOpenTuiEvents.layer))
      ))

    it.effect("uses the events and host a Case's layer provides", () =>
      play(Effect.gen(function*() {
        const Ref = OpenTui.ref("Area", "textarea")
        const Message = UiSchema.TaggedEnum({
          Focus: {},
          Resized: {},
          Done: {}
        })
        const App = OpenTui.component({
          name: "Layered",
          model: Schema.Number,
          message: Message
        }).make({
          init: () => 0,
          update: {
            Focus: ($) => $.run(OpenTuiCommand.focus(Ref, () => Message.Done())),
            Resized: ($) => $.model + 1,
            Done: ($) => $.model
          },
          subscriptions: () => [
            OpenTuiSubscription.onResize(() => Message.Resized())
          ],
          view: (h) => h.textarea.ref(Ref)
        })
        const cases = Case.make(App, {
          layered: { props: {}, layer: TestOpenTuiEvents.layer }
        })
        const app = yield* OpenTuiPlay.fromCase(cases.layered)
        yield* app.resize(100, 30)
        assert.strictEqual(app.root.model(), 1)
        app.root.send(Message.Focus())
        yield* app.expect(Locator.tag("textarea")).toBeFocused()
      })))

    it.effect("pastes, resizes and scrolls", () =>
      play(Effect.gen(function*() {
        const App = OpenTui.component({
          name: "Terminal",
          model: Log,
          message: Logged
        }).make({
          init,
          update: logged,
          subscriptions: () => [
            OpenTuiSubscription.onResize(({ height, width }) => log(`resize ${width}x${height}`)),
            OpenTuiSubscription.onPaste(({ text }) => log(`paste ${text}`))
          ],
          view: (h, model) =>
            h.scrollbox.on(
              "mousescroll",
              ({ scroll }) => log(`scroll ${scroll?.direction} ${scroll?.delta}`)
            ).children(
              h.input.value(model.value).focused(true).on(
                "input",
                ({ value }) => Logged.Changed({ value })
              )
            )
        })
        const app = yield* OpenTuiPlay.make(App, {})
        yield* app.paste("hi")
        yield* app.resize(100, 30)
        yield* app.scroll(Locator.tag("input"), "down", 3)
        assert.deepStrictEqual(app.root.model()?.log, [
          "paste hi",
          "value hi",
          "resize 100x30",
          "scroll down 3"
        ])
      })))

    it.effect("counts a key a listener heard without a message as ignored", () => {
      const App = OpenTui.component({
        name: "Shortcuts",
        model: Log,
        message: Logged
      }).make({
        init,
        update: logged,
        subscriptions: () => [
          OpenTuiSubscription.shortcuts([{ key: "q", message: log("quit") }])
        ],
        view: (h) => h.text("app")
      })
      return play(Effect.gen(function*() {
        const app = yield* OpenTuiPlay.make(App, {})
        yield* app.pressKey("w")
        yield* app.expectIgnored()
        yield* app.pressKey("q")
        assert.deepStrictEqual(app.root.model()?.log, ["quit"])
      }))
    })

    it.effect("names the fix when nothing has focus or nothing listens", () =>
      Effect.gen(function*() {
        const App = OpenTui.component({
          name: "Unfocused",
          model: Log,
          message: Logged
        }).make({
          init,
          update: logged,
          view: (h) =>
            h.box.children(
              h.input,
              h.select.options([{ name: "One", description: "" }])
                .focused(true),
              h.text("label")
            )
        })
        const Blank = OpenTui.component({
          name: "Blank",
          model: Log,
          message: Logged
        }).make({ init, update: logged, view: (h) => h.input })
        assert.strictEqual(
          yield* failure(
            Effect.flatMap(OpenTuiPlay.make(Blank, {}), (app) => app.type("a"))
          ),
          "OpenTuiPlay.type: nothing has focus: click it, or render it with focused(true)"
        )
        assert.strictEqual(
          yield* failure(
            Effect.flatMap(
              OpenTuiPlay.make(App, {}),
              (app) => app.pressKey("down")
            )
          ),
          "OpenTuiPlay.pressKey: nothing listens for \"down\": no key listener heard it, and the focused <select> has no keydown handler; select(locator, index) picks an option"
        )
        assert.strictEqual(
          yield* failure(
            Effect.flatMap(
              OpenTuiPlay.make(App, {}),
              (app) => app.click("label")
            )
          ),
          "OpenTuiPlay.click: nothing handles \"mousedown\" or \"mouseup\" at text \"label\", and nothing focusable holds it"
        )
      }))

    it.effect("sends keydown to the focused element only", () =>
      Effect.gen(function*() {
        const App = OpenTui.component({
          name: "Nested",
          model: Log,
          message: Logged
        }).make({
          init,
          update: logged,
          view: (h) =>
            h.box.on("keydown", log("outer")).children(
              h.textarea.focused(true)
            )
        })
        const message = yield* failure(Effect.gen(function*() {
          const app = yield* OpenTuiPlay.make(App, {})
          yield* app.pressKey("a")
        }))
        expect(message).toMatch(
          /the focused <textarea> has no keydown handler; type\(text\) types into it$/
        )
        // `fire` doesn't bubble a key either.
        const fired = yield* failure(Effect.gen(function*() {
          const app = yield* OpenTuiPlay.make(App, {})
          yield* app.fire(Locator.tag("textarea"), "keydown", {})
        }))
        expect(fired).toMatch(/nothing handles "keydown"/)
      }))
  })

  describe("matches the real renderer", () => {
    it.effect("routing keys and typing", () =>
      Effect.gen(function*() {
        const real = yield* Effect.scoped(Effect.gen(function*() {
          const app = yield* OpenTuiTest.mount(Keys, {}, {
            width: 34,
            height: 8
          })
          yield* app.typeText("axzb")
          return app.root.model()
        }))
        const simulated = yield* play(Effect.gen(function*() {
          const app = yield* OpenTuiPlay.make(Keys, {})
          yield* app.type("axzb")
          return app.root.model()
        }))
        assert.deepStrictEqual(simulated, real)
        assert.strictEqual(real?.value, "ab")
      }))

    it.effect("pressing, releasing and focusing", () =>
      Effect.gen(function*() {
        const real = yield* Effect.scoped(Effect.gen(function*() {
          const app = yield* OpenTuiTest.mount(Clicks, {}, {
            width: 60,
            height: 5
          })
          yield* app.click(1, 1)
          yield* app.click(21, 1)
          yield* app.click(41, 1)
          return app.root.model()?.log
        }))
        const simulated = yield* play(Effect.gen(function*() {
          const app = yield* OpenTuiPlay.make(Clicks, {})
          yield* app.click("A")
          yield* app.click("C")
          yield* app.click("D")
          return app.root.model()?.log
        }))
        assert.deepStrictEqual(simulated, real)
      }))

    it.effect("settling a focus handler's message before the release", () =>
      Effect.gen(function*() {
        const real = yield* Effect.scoped(Effect.gen(function*() {
          const app = yield* OpenTuiTest.mount(Vanishing, {}, {
            width: 20,
            height: 5
          })
          // The press's re-render lands before the release, as the Play settles.
          yield* Effect.promise(() => app.setup.mockMouse.pressDown(0, 0))
          yield* app.settle
          yield* Effect.promise(() => app.setup.mockMouse.release(0, 0))
          yield* app.settle
          return app.root.model()?.log
        }))
        const simulated = yield* play(Effect.gen(function*() {
          const app = yield* OpenTuiPlay.make(Vanishing, {})
          yield* app.click(Locator.tag("input"))
          return app.root.model()?.log
        }))
        assert.deepStrictEqual(simulated, real)
      }))

    it.effect("which elements a press focuses", () =>
      Effect.forEach(probedTags, (tag) =>
        Effect.gen(function*() {
          const real = yield* Effect.scoped(Effect.gen(function*() {
            const app = yield* OpenTuiTest.mount(Probe(tag), {}, {
              width: 20,
              height: 5
            })
            yield* app.click(0, 0)
            return app.root.model()?.log
          }))
          const simulated = yield* play(Effect.gen(function*() {
            const app = yield* OpenTuiPlay.make(Probe(tag), {})
            yield* app.click(
              tag === "text"
                ? Locator.text("in")
                : Locator.inside(
                  Locator.tag("box"),
                  Locator.tag(tag.split(" ").at(-1)!)
                )
            )
            return app.root.model()?.log
          }))
          assert.deepStrictEqual([tag, simulated], [tag, real])
        }), { discard: true }))

    it.effect("focus at commit, and edits the Model refused", () =>
      Effect.gen(function*() {
        const real = yield* Effect.scoped(Effect.gen(function*() {
          const app = yield* OpenTuiTest.mount(Fields, {}, {
            width: 34,
            height: 14
          })
          yield* app.typeText("a3")
          app.root.send({ _tag: "Focus", target: "textarea" })
          yield* app.settle
          yield* app.typeText("!z")
          app.root.send({ _tag: "Focus", target: "input" })
          yield* app.settle
          return app.root.model()
        }))
        const simulated = yield* play(Effect.gen(function*() {
          const app = yield* OpenTuiPlay.make(Fields, {})
          yield* app.type("a3")
          app.root.send({ _tag: "Focus", target: "textarea" })
          yield* app.type("!z")
          app.root.send({ _tag: "Focus", target: "input" })
          yield* TestHost.settle
          return app.root.model()
        }))
        assert.deepStrictEqual(simulated, real)
      }))
  })
})
