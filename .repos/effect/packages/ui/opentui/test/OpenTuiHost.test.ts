import { OpenTui, OpenTuiCommand, OpenTuiHost, OpenTuiSubscription } from "@effect/ui-opentui"
import { OpenTuiTest } from "@effect/ui-opentui/testing"
import { describe, expect, it } from "@effect/vitest"
import * as OT from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, Option, Schema } from "effect"
import { Head, UiSchema } from "effect/ui"

const ClipboardMessage = UiSchema.TaggedEnum({
  RequestedWrite: { text: Schema.String },
  RequestedRead: { primary: Schema.Boolean },
  RequestedClear: {},
  Completed: { result: Schema.String }
})

const ClipboardApp = OpenTui.component({
  name: "ClipboardApp",
  model: Schema.Struct({ results: Schema.Array(Schema.String) }),
  message: ClipboardMessage
}).make({
  init: () => ({ results: [] }),
  update: {
    RequestedWrite: ($, { text }) =>
      $.run(
        OpenTuiCommand.writeClipboardText(text, ({ status }) => ClipboardMessage.Completed({ result: status }))
      ),
    RequestedRead: ($, { primary }) =>
      $.run(OpenTuiCommand.readClipboardText(
        (read) =>
          ClipboardMessage.Completed({
            result: read.status === "read" ? `read:${read.text}` : read.status
          }),
        primary ? { selection: "primary" } : undefined
      )),
    RequestedClear: ($) =>
      $.run(
        OpenTuiCommand.clearClipboard(({ status }) => ClipboardMessage.Completed({ result: status }))
      ),
    Completed: ($, { result }) => $.evolve({ results: (results) => [...results, result] })
  },
  view: (h) => h.text("clipboard")
})

describe("OpenTuiHost", () => {
  it.effect("renders layout, text modifiers, mouse clicks, controlled input, and head title", () =>
    Effect.gen(function*() {
      const Message = UiSchema.TaggedEnum({
        ClickedIncrement: {},
        UpdatedName: { value: Schema.String }
      })

      const Counter = OpenTui.component({
        name: "Counter",
        model: Schema.Struct({ count: Schema.Number, name: Schema.String }),
        message: Message
      }).make({
        init: () => ({ count: 0, name: "" }),
        update: {
          ClickedIncrement: ($) => $.evolve({ count: (n) => n + 1 }),
          UpdatedName: ($, { value }) => $.evolve({ name: value.toUpperCase() })
        },
        head: ({ model }) => [Head.title(`Count ${model.count}`)],
        view: (h, model) =>
          h.box.style({
            border: true,
            flexDirection: "column",
            width: 36
          }).title("Counter").children(
            h.text(
              "Count: ",
              h.b(String(model.count)),
              h.br,
              h.i("hi "),
              h.u("u"),
              " ",
              h.a.href("https://effect.website").children("link")
            ),
            h.box.style({ border: true, width: 10 }).on(
              "mousedown",
              Message.ClickedIncrement()
            ).children(h.text("[ + ]")),
            h.input.style({ width: 20 }).placeholder("name").value(model.name)
              .focused(true).on("input", ({ value }) => Message.UpdatedName({ value })),
            model.count > 0
              ? h.text.key("positive").style({ fg: "#00ff00" }).children(
                "positive!"
              )
              : false
          )
      })

      const app = yield* OpenTuiTest.mount(Counter, {}, {
        width: 40,
        height: 12
      })
      expect(app.titles).toEqual(["Count 0"])
      expect(app.captureFrame()).toContain("Count: 0")

      yield* app.click(3, 4)
      expect(app.root.model()?.count).toBe(1)
      expect(app.titles).toEqual(["Count 0", "Count 1"])
      expect(app.captureFrame()).toContain("positive!")

      yield* app.typeText("tim")
      expect(app.root.model()?.name).toBe("TIM")
      expect(app.captureFrame()).toContain("TIM")
    }))

  it.effect("synchronously prevents default on global shortcuts before focused input consumes the key", () =>
    Effect.gen(function*() {
      const Message = UiSchema.TaggedEnum({
        UpdatedValue: { value: Schema.String },
        PressedShortcut: { key: Schema.String },
        ToggledBlock: {}
      })

      const App = OpenTui.component({
        name: "ShortcutPreventDefault",
        model: Schema.Struct({
          value: Schema.String,
          shortcuts: Schema.Array(Schema.String),
          blockX: Schema.Boolean
        }),
        message: Message
      }).make({
        init: () => ({ value: "", shortcuts: [], blockX: true }),
        update: {
          UpdatedValue: ($, { value }) => $.evolve({ value }),
          PressedShortcut: ($, { key }) => $.evolve({ shortcuts: (list) => [...list, key] }),
          ToggledBlock: ($) => $.evolve({ blockX: (b) => !b })
        },
        subscriptions: ({ model }) => [
          OpenTuiSubscription.shortcuts([
            ...(model.blockX
              ? [{
                key: "x",
                message: Message.PressedShortcut({ key: "x" }),
                whileTyping: true
              }]
              : []),
            {
              key: "escape",
              message: Message.ToggledBlock(),
              whileTyping: true
            }
          ])
        ],
        view: (h, model) =>
          h.box.style({ flexDirection: "column", width: 30 }).children(
            h.input.style({ width: 20 }).value(model.value).focused(true)
              .on("input", ({ value }) => Message.UpdatedValue({ value })),
            h.text(`val=${model.value}`)
          )
      })

      const app = yield* OpenTuiTest.mount(App, {}, { width: 34, height: 8 })
      yield* app.typeText("axb")
      expect(app.root.model()?.value).toBe("ab")
      expect(app.root.model()?.shortcuts).toEqual(["x"])

      yield* app.pressEscape
      yield* app.typeText("x")
      expect(app.root.model()?.value).toBe("abx")
    }))

  it.effect("reverts rejected controlled edits on input, textarea, and select, and preserves select options across inline arrays", () =>
    Effect.gen(function*() {
      const Target = Schema.Literals(["input", "textarea", "select"])
      const Message = UiSchema.TaggedEnum({
        UpdatedInput: { value: Schema.String },
        UpdatedArea: { value: Schema.String },
        ChangedSelect: { index: Schema.Number },
        PickedItem: { index: Schema.Number },
        Focused: { target: Target },
        BumpedTick: {}
      })

      const Form = OpenTui.component({
        name: "ControlledForm",
        model: Schema.Struct({
          digits: Schema.String,
          notes: Schema.String,
          index: Schema.Number,
          picked: Schema.Array(Schema.Number),
          focusTarget: Target,
          tick: Schema.Number
        }),
        message: Message
      }).make({
        init: () => ({
          digits: "12",
          notes: "ok",
          index: 1,
          picked: [],
          focusTarget: "input" as const,
          tick: 0
        }),
        update: {
          UpdatedInput: ($, { value }) => /^\d*$/.test(value) ? $.evolve({ digits: value }) : $.model,
          UpdatedArea: ($, { value }) => value.includes("!") ? $.model : $.evolve({ notes: value }),
          ChangedSelect: ($, { index }) => index === 2 ? $.model : $.evolve({ index }),
          PickedItem: ($, { index }) => $.evolve({ picked: (items) => [...items, index] }),
          Focused: ($, { target }) => $.evolve({ focusTarget: target }),
          BumpedTick: ($) => $.evolve({ tick: (n) => n + 1 })
        },
        view: (h, model) =>
          h.box.style({ flexDirection: "column", width: 30, height: 12 })
            .children(
              h.input.style({ width: 20 }).value(model.digits)
                .focused(model.focusTarget === "input").on(
                  "input",
                  ({ value }) => Message.UpdatedInput({ value })
                ),
              h.textarea.style({ width: 20, height: 3 }).value(model.notes)
                .focused(model.focusTarget === "textarea")
                .on("input", ({ value }) => Message.UpdatedArea({ value })),
              h.select.style({ width: 20, height: 6 }).options([
                { name: "One", description: "first" },
                { name: "Two", description: "second" },
                { name: "Locked", description: "rejected" }
              ]).selectedIndex(model.index)
                .focused(model.focusTarget === "select")
                .on(
                  "selectionChanged",
                  ({ index }) => Message.ChangedSelect({ index })
                )
                .on(
                  "itemSelected",
                  ({ index }) => Message.PickedItem({ index })
                ),
              h.text(`tick=${model.tick}`)
            )
      })

      const app = yield* OpenTuiTest.mount(Form, {}, { width: 34, height: 14 })
      yield* app.typeText("a3")
      expect(app.root.model()?.digits).toBe("123")
      expect(app.captureFrame()).toContain("123")
      expect(app.captureFrame()).not.toContain("12a")

      app.root.send(Message.Focused({ target: "textarea" }))
      yield* app.settle
      yield* app.typeText("!z")
      expect(app.root.model()?.notes).toBe("okz")
      expect(app.captureFrame()).toContain("okz")
      expect(app.captureFrame()).not.toContain("!")

      app.root.send(Message.Focused({ target: "select" }))
      yield* app.settle
      yield* app.pressArrow("down")
      yield* app.pressEnter
      expect(app.root.model()?.index).toBe(1)
      expect(app.root.model()?.picked).toEqual([1])

      app.root.send(Message.BumpedTick())
      yield* app.settle
      yield* app.pressEnter
      expect(app.root.model()?.picked).toEqual([1, 1])
    }))

  it.effect("applies focus transitions in commit order and supports OpenTuiCommand ref actions and quit", () =>
    Effect.gen(function*() {
      const First = OpenTui.ref("First", "input")
      const Scroll = OpenTui.ref("Scroll", "scrollbox")

      const Message = UiSchema.TaggedEnum({
        UpdatedFirst: { value: Schema.String },
        UpdatedSecond: { value: Schema.String },
        SwitchedFocus: {},
        RequestedMeasure: {},
        Measured: { width: Schema.Number },
        RequestedScroll: {},
        Scrolled: { found: Schema.Boolean },
        RequestedQuit: {}
      })

      const App = OpenTui.component({
        name: "FocusAndCommands",
        model: Schema.Struct({
          active: Schema.Literals(["first", "second"]),
          firstText: Schema.String,
          secondText: Schema.String,
          measuredWidth: Schema.Number,
          scrolled: Schema.Boolean
        }),
        message: Message
      }).make({
        init: () => ({
          active: "first" as const,
          firstText: "",
          secondText: "",
          measuredWidth: 0,
          scrolled: false
        }),
        update: {
          UpdatedFirst: ($, { value }) => $.evolve({ firstText: value }),
          UpdatedSecond: ($, { value }) => $.evolve({ secondText: value }),
          SwitchedFocus: ($) =>
            $.evolve({
              active: (a) => (a === "first" ? "second" : "first")
            }),
          RequestedMeasure: ($) =>
            $.run(
              OpenTuiCommand.measure(First, (rect) =>
                Message.Measured({
                  width: Option.isSome(rect) ? rect.value.width : -1
                }))
            ),
          Measured: ($, { width }) => $.evolve({ measuredWidth: width }),
          RequestedScroll: ($) =>
            $.run(
              OpenTuiCommand.scrollTo(Scroll, 2, ({ found }) => Message.Scrolled({ found }))
            ),
          Scrolled: ($, { found }) => $.evolve({ scrolled: found }),
          RequestedQuit: ($) => $.run(OpenTuiCommand.quit())
        },
        view: (h, model) =>
          h.box.style({ flexDirection: "column", width: 24, height: 10 })
            .children(
              h.input.ref(First).style({ width: 16 }).value(model.firstText)
                .focused(model.active === "first")
                .on("input", ({ value }) => Message.UpdatedFirst({ value })),
              h.input.style({ width: 16 }).value(model.secondText)
                .focused(model.active === "second")
                .on("input", ({ value }) => Message.UpdatedSecond({ value })),
              h.scrollbox.ref(Scroll).style({ width: 20, height: 4 }).children(
                h.text("line 1"),
                h.text("line 2"),
                h.text("line 3"),
                h.text("line 4"),
                h.text("line 5")
              )
            )
      })

      const app = yield* OpenTuiTest.mount(App, {}, { width: 30, height: 12 })
      yield* app.typeText("a")
      expect(app.root.model()?.firstText).toBe("a")
      expect(app.root.model()?.secondText).toBe("")

      app.root.send(Message.SwitchedFocus())
      yield* app.settle
      yield* app.typeText("b")
      expect(app.root.model()?.firstText).toBe("a")
      expect(app.root.model()?.secondText).toBe("b")

      app.root.send(Message.RequestedMeasure())
      yield* app.settle
      expect(app.root.model()?.measuredWidth).toBe(16)

      app.root.send(Message.RequestedScroll())
      yield* app.settle
      expect(app.root.model()?.scrolled).toBe(true)

      app.root.send(Message.RequestedQuit())
      yield* app.settle
      expect(app.setup.renderer.isDestroyed).toBe(true)
    }))

  it.effect("runs clipboard Commands against the in-memory test clipboard", () =>
    Effect.gen(function*() {
      const app = yield* OpenTuiTest.mount(ClipboardApp, {})
      app.clipboard.set("primary", "seeded")
      for (
        const message of [
          ClipboardMessage.RequestedWrite({ text: "hello" }),
          ClipboardMessage.RequestedRead({ primary: false }),
          ClipboardMessage.RequestedRead({ primary: true }),
          ClipboardMessage.RequestedClear()
        ]
      ) {
        app.root.send(message)
        yield* app.settle
      }
      expect(app.root.model()?.results).toEqual([
        "written",
        "read:hello",
        "read:seeded",
        "cleared"
      ])
      expect(app.clipboard.get("clipboard")).toBeUndefined()
    }))

  it.effect("maps clipboard outcomes to statuses and disposes the clipboard on destroy", () =>
    Effect.gen(function*() {
      const outcomes: Array<() => Promise<any>> = [
        async () => ({
          host: { status: "unsupported" },
          terminal: { status: "attempted", capability: "supported" }
        }),
        async () => ({
          host: { status: "timed-out" },
          terminal: { status: "not-attempted", capability: "unknown" }
        }),
        async () => ({
          host: { status: "not-attempted" },
          terminal: { status: "not-attempted", capability: "unsupported" }
        }),
        () => Promise.reject(new Error("invalid text")),
        async () => ({ status: "limit-exceeded" })
      ]
      let created = 0
      let disposed = 0
      let calls = 0
      const next = () => {
        calls++
        return outcomes.shift()!()
      }
      const app = yield* OpenTuiTest.mount(ClipboardApp, {}, {
        clipboard: () => {
          created++
          return {
            writeText: next,
            read: next,
            clear: next,
            dispose: async () => {
              disposed++
            }
          }
        }
      })
      expect(created).toBe(0)
      for (
        const message of [
          ClipboardMessage.RequestedClear(),
          ClipboardMessage.RequestedWrite({ text: "b" }),
          ClipboardMessage.RequestedWrite({ text: "c" }),
          ClipboardMessage.RequestedWrite({ text: "" }),
          ClipboardMessage.RequestedRead({ primary: false })
        ]
      ) {
        app.root.send(message)
        yield* app.settle
      }
      expect(app.root.model()?.results).toEqual([
        "sent",
        "failed",
        "unsupported",
        "failed",
        "failed"
      ])
      expect(created).toBe(1)
      app.setup.renderer.destroy()
      expect(disposed).toBe(1)
      app.root.send(ClipboardMessage.RequestedWrite({ text: "late" }))
      yield* app.settle
      expect(app.root.model()?.results.at(-1)).toBe("failed")
      expect(calls).toBe(5)
    }))

  it.effect("moves a node still attached elsewhere to another parent within one flush, keeping its focus", () =>
    Effect.gen(function*() {
      const setup = yield* Effect.acquireRelease(
        Effect.promise(() => createTestRenderer({ width: 20, height: 6 })),
        (setup) => Effect.promise(() => setup.dispose())
      )
      const renderer = setup.renderer
      const host = OpenTuiHost.makeHost(renderer)
      const root = renderer.root as unknown as ReturnType<typeof host.createElement>
      const a = host.createElement("box", {})
      const b = host.createElement("box", {})
      const label = host.createElement("text", {})
      const input = host.createElement("input", {})
      const word = host.createText("word")
      host.insertBefore(root, a, undefined)
      host.insertBefore(root, b, undefined)
      host.insertBefore(root, label, undefined)
      host.insertBefore(a, input, undefined)
      host.insertBefore(label, word, undefined)
      host.setProp(input, "focused", true)
      host.commit!()
      const renderable = input as OT.InputRenderable
      expect(renderable.focused).toBe(true)

      // No remove first: the kernel inserts it into its new parent directly.
      host.insertBefore(b, input, undefined)
      // A text node moving from a text parent to a layout one.
      host.insertBefore(b, word, input)
      host.commit!()
      expect(host.parentOf(input)).toBe(b)
      expect(host.parentOf(word)).toBe(b)
      expect(host.nextOf(word)).toBe(input)
      expect((a as OT.BoxRenderable).getChildren()).toEqual([])
      expect((label as OT.TextRenderable).getTextChildren()).toEqual([])
      expect(renderable.isDestroyed).toBe(false)
      expect(renderable.focused).toBe(true)

      // Removed, then placed elsewhere before the flush commits.
      host.remove(input)
      host.insertBefore(a, input, undefined)
      host.commit!()
      expect(host.parentOf(input)).toBe(a)
      expect(renderable.isDestroyed).toBe(false)
      expect(renderable.focused).toBe(true)

      // Removed and not placed again: destroyed on commit.
      host.remove(input)
      host.commit!()
      expect(renderable.isDestroyed).toBe(true)
    }))

  it.effect("stops mouse propagation on innermost handler even when returning undefined, and resets removed style props", () =>
    Effect.gen(function*() {
      const Message = UiSchema.TaggedEnum({
        OuterClicked: {},
        ToggledBorder: {}
      })

      const App = OpenTui.component({
        name: "PropagationAndStyleReset",
        model: Schema.Struct({
          outerClicks: Schema.Number,
          bordered: Schema.Boolean
        }),
        message: Message
      }).make({
        init: () => ({ outerClicks: 0, bordered: true }),
        update: {
          OuterClicked: ($) => $.evolve({ outerClicks: (n) => n + 1 }),
          ToggledBorder: ($) => $.evolve({ bordered: (b) => !b })
        },
        view: (h, model) =>
          h.box.style({
            width: 24,
            height: 6,
            ...(model.bordered ? { border: true } : {})
          }).on("mousedown", Message.OuterClicked()).children(
            h.box.style({ width: 12, height: 3 }).on(
              "mousedown",
              () => undefined
            )
              .children(h.text("inner"))
          )
      })

      const app = yield* OpenTuiTest.mount(App, {}, { width: 28, height: 8 })
      expect(app.captureFrame()).toContain("┌")

      yield* app.click(3, 2)
      expect(app.root.model()?.outerClicks).toBe(0)

      app.root.send(Message.ToggledBorder())
      yield* app.settle
      expect(app.captureFrame()).not.toContain("┌")
    }))

  it.effect("constructs custom renderables from the element's props via renderables and h.el", () =>
    Effect.gen(function*() {
      const boxes: Array<CustomBox> = []
      // `segments` is read only when the renderable is constructed.
      class CustomBox extends OT.BoxRenderable {
        readonly #segments: number | undefined
        constructor(
          ctx: OT.RenderContext,
          options: OT.BoxOptions & { readonly segments?: number }
        ) {
          super(ctx, { ...options, title: "CustomTag" })
          this.#segments = options.segments
          boxes.push(this)
        }
        get segments() {
          return this.#segments
        }
      }
      const Message = UiSchema.TaggedEnum({ ToggledBorder: {} })

      const App = OpenTui.component({
        name: "CustomEl",
        model: Schema.Boolean,
        message: Message
      }).make({
        init: () => true,
        update: { ToggledBorder: ($) => !$.model },
        view: (h, bordered) =>
          h.box.children(
            h.el("custom-box").prop("segments", 3).prop("width", 18).prop(
              "border",
              bordered ? true : undefined
            ).children(h.text("custom!")),
            // An alias of a built-in keeps its defaults.
            h.el("altSlider")
          )
      })

      const app = yield* OpenTuiTest.mount(App, {}, {
        width: 22,
        height: 6,
        renderables: { "custom-box": CustomBox, altSlider: OT.SliderRenderable }
      })
      const frame = app.captureFrame()
      expect(frame).toContain("CustomTag")
      expect(frame).toContain("custom!")
      const [box] = boxes
      expect(box?.segments).toBe(3)

      app.root.send(Message.ToggledBorder())
      yield* app.settle
      expect(box?.border).toBe(false)
    }))

  it.effect("supports controlled and uncontrolled tabSelect and slider", () =>
    Effect.gen(function*() {
      const FocusTarget = Schema.Literals(["controlled", "uncontrolled"])
      const Message = UiSchema.TaggedEnum({
        ChangedTab: { index: Schema.Number },
        ChangedSlider: { value: Schema.Number },
        Logged: { entry: Schema.String },
        Updated: {
          focus: Schema.optional(FocusTarget),
          vertical: Schema.optional(Schema.Boolean),
          tick: Schema.optional(Schema.Number)
        }
      })

      const App = OpenTui.component({
        name: "TabSelectAndSlider",
        model: Schema.Struct({
          tab: Schema.Number,
          slider: Schema.Number,
          focus: FocusTarget,
          vertical: Schema.Boolean,
          tick: Schema.Number,
          log: Schema.Array(Schema.String)
        }),
        message: Message
      }).make({
        init: () => ({
          tab: 1,
          slider: 20,
          focus: "controlled" as const,
          vertical: false,
          tick: 0,
          log: []
        }),
        update: {
          ChangedTab: ($, { index }) => index === 2 ? $.model : $.evolve({ tab: index }),
          ChangedSlider: ($, { value }) =>
            $.evolve({
              slider: value > 50 ? $.model.slider : value,
              log: (xs) => [...xs, `slider:${value}`]
            }),
          Logged: ($, { entry }) => $.evolve({ log: (xs) => [...xs, entry] }),
          Updated: ($, patch) =>
            $.evolve({
              focus: patch.focus ?? $.model.focus,
              vertical: patch.vertical ?? $.model.vertical,
              tick: patch.tick ?? $.model.tick
            })
        },
        view: (h, model) =>
          h.box.style({ flexDirection: "column", width: 44, height: 14 })
            .children(
              h.tabSelect.style({ width: 40, tabWidth: 12 }).selectedIndex(
                model.tab
              ).options([
                { name: "Home", description: "home tab" },
                { name: "Logs", description: "logs tab" },
                { name: "Locked", description: "rejected tab" }
              ]).focused(model.focus === "controlled")
                .on(
                  "selectionChanged",
                  ({ index }) => Message.ChangedTab({ index })
                )
                .on(
                  "itemSelected",
                  ({ index }) => Message.Logged({ entry: `tab:${index}` })
                ),
              h.tabSelect.style({ width: 40, tabWidth: 12 }).options([
                { name: "Alpha", description: "alpha tab" },
                { name: "Beta", description: "beta tab" }
              ]).focused(model.focus === "uncontrolled")
                .on(
                  "selectionChanged",
                  ({ index }) => Message.Logged({ entry: `utab-change:${index}` })
                )
                .on(
                  "itemSelected",
                  ({ index }) => Message.Logged({ entry: `utab-pick:${index}` })
                ),
              h.slider.style({
                orientation: model.vertical ? "vertical" : "horizontal",
                width: model.vertical ? 2 : 20,
                height: model.vertical ? 5 : 1,
                min: 0,
                max: 100
              }).value(model.slider).on(
                "change",
                ({ value }) => Message.ChangedSlider({ value })
              ),
              h.slider.style({
                width: 20,
                height: 1,
                min: 0,
                max: 100
              }).on(
                "change",
                ({ value }) => Message.Logged({ entry: `uslider:${value}` })
              ),
              h.text(`tick=${model.tick}`)
            )
      })

      const app = yield* OpenTuiTest.mount(App, {}, { width: 48, height: 16 })
      const frame = app.captureFrame()
      expect(frame).toContain("Home")
      expect(frame).toContain("logs tab")

      yield* app.pressArrow("right")
      yield* app.pressEnter
      yield* app.pressArrow("left")
      yield* app.pressEnter
      expect(app.root.model()?.tab).toBe(0)

      app.root.send(Message.Updated({ focus: "uncontrolled" }))
      yield* app.settle
      yield* app.pressArrow("right")
      app.root.send(Message.Updated({ tick: 1 }))
      yield* app.settle
      yield* app.pressEnter

      const children = app.setup.renderer.root.getChildren()[0]!.getChildren()
      const controlledSlider = children[2] as OT.SliderRenderable
      const uncontrolledSlider = children[3] as OT.SliderRenderable

      expect(controlledSlider.value).toBe(20)
      yield* app.click(controlledSlider.x + 16, controlledSlider.y)
      expect(controlledSlider.value).toBe(20)
      yield* app.click(controlledSlider.x + 8, controlledSlider.y)
      expect(controlledSlider.value).toBe(40)
      app.root.send(Message.Updated({ vertical: true }))
      yield* app.settle
      expect(controlledSlider.orientation).toBe("vertical")

      yield* app.click(uncontrolledSlider.x + 12, uncontrolledSlider.y)
      app.root.send(Message.Updated({ tick: 2 }))
      yield* app.settle
      expect(uncontrolledSlider.value).toBe(60)

      expect(app.root.model()?.log).toEqual([
        "tab:1",
        "tab:0",
        "utab-change:1",
        "utab-pick:1",
        "slider:80",
        "slider:40",
        "uslider:60"
      ])
    }))

  it.effect("renders code, lineNumber, diff, markdown, and asciiFont, clears removed code content, and preserves hidden line numbers across remount", () =>
    Effect.gen(function*() {
      const Message = UiSchema.TaggedEnum({
        ToggledCode: {},
        ClearedContent: {},
        HidLineNumbers: {}
      })
      const sampleDiff = [
        "--- a/demo.ts",
        "+++ b/demo.ts",
        "@@ -1,1 +1,1 @@",
        "-const oldVal = 1",
        "+const newVal = 2"
      ].join("\n")

      const App = OpenTui.component({
        name: "DisplayTags",
        model: Schema.Struct({
          showCode: Schema.Boolean,
          hasContent: Schema.Boolean,
          showLineNumbers: Schema.Boolean
        }),
        message: Message
      }).make({
        init: () => ({
          showCode: true,
          hasContent: true,
          showLineNumbers: true
        }),
        update: {
          ToggledCode: ($) => $.evolve({ showCode: (b) => !b }),
          ClearedContent: ($) => $.evolve({ hasContent: false }),
          HidLineNumbers: ($) => $.evolve({ showLineNumbers: false })
        },
        view: (h, model) =>
          h.box.style({ flexDirection: "column", width: 50, height: 22 })
            .children(
              h.lineNumber.style({
                width: 40,
                height: 2,
                showLineNumbers: model.showLineNumbers
              }).children(
                model.showCode
                  ? h.code.style({
                    ...(model.hasContent
                      ? { content: "const a = 1\nconst b = 2" }
                      : {}),
                    width: 34,
                    height: 2
                  })
                  : false
              ),
              h.diff.style({
                diff: sampleDiff,
                view: "unified",
                width: 40,
                height: 3
              }),
              h.markdown.style({
                content: "# Title\n\n- bullet item",
                width: 40
              }),
              h.asciiFont.style({ text: "HI", font: "tiny" })
            )
      })

      const app = yield* OpenTuiTest.mount(App, {}, { width: 54, height: 24 })
      const frame = app.captureFrame()
      expect(frame.split("\n")[0]!.trimEnd()).toBe(" 1 const a = 1")
      expect(frame).toContain("const b = 2")
      expect(frame).toContain("oldVal")
      expect(frame).toContain("newVal")
      expect(frame).toContain("Title")
      expect(frame).toContain("bullet item")
      expect(frame).toContain("█▀█ █")

      app.root.send(Message.HidLineNumbers())
      yield* app.settle
      expect(app.captureFrame().split("\n")[0]!.trimEnd()).toBe("const a = 1")

      app.root.send(Message.ToggledCode())
      yield* app.settle
      expect(app.captureFrame()).not.toContain("const a = 1")

      app.root.send(Message.ToggledCode())
      yield* app.settle
      expect(app.captureFrame().split("\n")[0]!.trimEnd()).toBe("const a = 1")

      app.root.send(Message.ClearedContent())
      yield* app.settle
      expect(app.captureFrame()).not.toContain("const a = 1")
    }))
})
