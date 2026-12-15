import { assert, describe, it } from "@effect/vitest"
import { Cause, Effect, Redacted, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component, Feature, Mount, UiSchema, View } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator, Scene } from "effect/ui/testing"
import { Badge, Note, NoteEvents, NoteMessage, SaveNote } from "./fixtures/notes.ts"
import { defect } from "./utils/scoped.ts"

const save = HtmlLocator.role("button", { name: "save" })
const saveAgain = HtmlLocator.role("button", { name: "save again" })
const text = HtmlLocator.label("Text")
const status = HtmlLocator.role("status")

describe("Scene", () => {
  it.effect("follows a flow: an interaction, a Command resolved, an event acknowledged, an ignored interaction", () =>
    Effect.gen(function*() {
      const scene = yield* Scene.make(Note, {})
      scene.fire(text, "input", { value: "milk", checked: false })
        .click(save)
        .expect(Locator.text("saving")).toExist()
        .expectExact(SaveNote.make({ text: "milk" }))
        .resolve(SaveNote, NoteMessage.Saved())
        .emitted(NoteEvents.Saved({ text: "milk" }))
        .expect(status).toHaveText("saved milk")
        // Already saved: the handler returns no message.
        .click(saveAgain)
        .expectIgnored()
    }))

  it.effect("an interaction throws while a Command is pending, until keepPending names it", () =>
    Effect.gen(function*() {
      const scene = Scene.start(Note, {})
      scene.click(save)
      assert.throws(
        () => scene.click(saveAgain),
        /^Scene\.click: earlier work isn't settled or acknowledged:\n {2}- notes\/SaveNote\(\{"text":""\}\) \[running\] is pending: settle it with resolve or fail, or keep it with keepPending/
      )
      scene.keepPending(SaveNote).click(saveAgain).expectExact(
        SaveNote.make({ text: "" }),
        SaveNote.make({ text: "" })
      )
      assert.throws(
        () => scene.childEmit(Badge, "Badge", { _tag: "Opened", count: 1 }),
        /^Scene\.childEmit: earlier work/
      )
      // Kept or not, the end of make checks it.
      const message = yield* defect(Effect.gen(function*() {
        const scene = yield* Scene.make(Note, {})
        scene.click(save).keepPending(SaveNote)
      }))
      assert.match(
        message,
        /^Scene\.make: the test ends with work not settled or acknowledged:\n {2}- notes\/SaveNote/
      )
    }))

  it.effect("an ignored interaction is acknowledged with expectIgnored, before the next acting step and by the end", () =>
    Effect.gen(function*() {
      const scene = Scene.start(Note, {}).given((model) => ({
        ...model,
        saved: true
      }))
      scene.click(saveAgain)
      assert.throws(
        () => scene.expectHandled(),
        /^Scene\.expectHandled: the last interaction produced no message/
      )
      assert.throws(
        () => scene.fire(text, "input", { value: "x", checked: false }),
        /the last interaction produced no message: acknowledge it with expectIgnored/
      )
      scene.expectIgnored().fire(text, "input", { value: "x", checked: false })
        .expectHandled()
      assert.throws(
        () => scene.expectIgnored(),
        /^Scene\.expectIgnored: the last interaction produced a message/
      )
      const message = yield* defect(Effect.gen(function*() {
        const scene = yield* Scene.make(Note, {})
        scene.given((model) => ({ ...model, saved: true })).click(saveAgain)
      }))
      assert.match(
        message,
        /^Scene\.make: .*\n {2}- the last interaction produced no message: acknowledge it with expectIgnored/
      )
    }))

  it("expect checks what a locator matches, and a failure lists the view's elements", () => {
    const scene = Scene.start(Note, {})
    scene.expect(save).toExist()
      .expect(Locator.text("missing")).toBeAbsent()
      .expect(Locator.tag("button")).toHaveCount(2)
      .expect(save).toHaveText(/^save$/)
    assert.throws(
      () => scene.expect(Locator.text("missing")).toExist(),
      /^Scene\.expect\(text "missing"\)\.toExist\(\): nothing matches; elements:\n {2}<div>savesave again\n {2}<input aria-label="Text">/
    )
    assert.throws(
      () => scene.expect(Locator.tag("button")).toHaveText("save"),
      /toHaveText\("save"\): 2 elements match/
    )
    assert.throws(
      () => scene.expect(save).toHaveText("saving"),
      /toHaveText\("saving"\): its text is "save"/
    )
    assert.throws(
      () => scene.expect(Locator.tag("button")).toHaveCount(1),
      /toHaveCount\(1\): 2 elements match/
    )
    assert.throws(
      () => scene.expect(save).toBeAbsent(),
      /toBeAbsent\(\): 1 elements match/
    )
  })

  it("expect.toHaveAttribute checks presence, value, absence, empty attributes, and single match", () => {
    const Card = Html.component({
      name: "Card",
      model: Schema.Null,
      message: Schema.Never
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) =>
        h.div(
          h.a.attr("href", "/docs").children("Docs"),
          h.button.disabled(true).children("Off"),
          h.button.disabled(false).children("On")
        )
    })
    const scene = Scene.start(Card, {})
    const link = Locator.tag("a")
    const off = Locator.text("Off")
    const on = Locator.text("On")

    const docsPattern = /^\/docs/g
    scene
      .expect(link).toHaveAttribute("href", "/docs")
      .expect(link).toHaveAttribute("href", docsPattern)
      .expect(link).toHaveAttribute("href", docsPattern)
      .expect(off).toHaveAttribute("disabled")
      .expect(off).toHaveAttribute("disabled", "")
      .expect(on).toHaveAttribute("disabled", false)

    assert.throws(
      () => scene.expect(on).toHaveAttribute("disabled"),
      /^Scene\.expect\(text "On"\)\.toHaveAttribute\("disabled"\): it has no "disabled" attribute; elements:/
    )
    assert.throws(
      () => scene.expect(on).toHaveAttribute("disabled", ""),
      /toHaveAttribute\("disabled", ""\): it has no "disabled" attribute; elements:/
    )
    assert.throws(
      () => scene.expect(on).toHaveAttribute("constructor"),
      /toHaveAttribute\("constructor"\): it has no "constructor" attribute; elements:/
    )
    assert.throws(
      () => scene.expect(link).toHaveAttribute("href", "/other"),
      /toHaveAttribute\("href", "\/other"\): its "href" attribute is "\/docs"; elements:/
    )
    assert.throws(
      () => scene.expect(off).toHaveAttribute("disabled", false),
      /toHaveAttribute\("disabled", false\): its "disabled" attribute is ""; elements:/
    )
    assert.throws(
      () => scene.expect(Locator.text("missing")).toHaveAttribute("href", false),
      /toHaveAttribute\("href", false\): 0 elements match/
    )
    assert.throws(
      () => scene.expect(Locator.tag("button")).toHaveAttribute("disabled"),
      /toHaveAttribute\("disabled"\): 2 elements match/
    )
  })

  it("expect.toHaveAttributes checks strings, RegExps, absence, and reports every mismatch", () => {
    const Gauge = Html.component({
      name: "Gauge",
      model: Schema.Null,
      message: Schema.Never
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) =>
        h.div.attrs({
          role: "meter",
          "aria-valuemin": "0",
          "aria-valuenow": "40",
          "aria-valuemax": "100",
          "data-active": ""
        })
    })
    const scene = Scene.start(Gauge, {})
    const meter = HtmlLocator.role("meter")

    scene.expect(meter).toHaveAttributes({
      "aria-valuemin": "0",
      "aria-valuenow": /^40$/,
      "aria-valuemax": "100",
      "data-active": "",
      "aria-busy": false,
      // TypeScript widens `false` to `boolean` under a key `Object.prototype` has.
      constructor: false as const
    })

    assert.throws(
      () =>
        scene.expect(meter).toHaveAttributes({
          "aria-valuenow": "30",
          "aria-valuemax": /^200/,
          "aria-label": "CPU",
          "data-active": false
        }),
      /Scene\.expect\(role "meter"\)\.toHaveAttributes\(.*\/\^200\/.*\): its "aria-valuenow" attribute is "40", its "aria-valuemax" attribute is "100", it has no "aria-label" attribute, its "data-active" attribute is ""; elements:/
    )
    assert.throws(
      () =>
        scene.expect(meter).toHaveAttributes({
          "aria-valuenow": undefined as any
        }),
      /false/
    )
    assert.throws(
      () => scene.expect(Locator.text("missing")).toHaveAttributes({ id: "x" }),
      /toHaveAttributes\(.+\): 0 elements match/
    )
  })

  it("fire throws when nothing handles the event, submit included", () => {
    const scene = Scene.start(Note, {})
    assert.throws(
      () => scene.fire(status, "submit"),
      /^Scene\.fire: nothing handles "submit" at role "status"/
    )
    assert.throws(
      () => scene.click(status),
      /^Scene\.click: nothing handles "click"/
    )
  })

  it.effect("childEmit is typed by the child, and finds only a child of that component", () =>
    Effect.gen(function*() {
      const scene = yield* Scene.make(Note, {})
      scene.childEmit(Badge, "Badge", { _tag: "Opened", count: 2 }).expect(
        status
      )
        .toHaveText("opened 2")
      assert.throws(
        () =>
          Scene.start(Note, {}).childEmit(Note, "Badge", {
            _tag: "Saved",
            text: ""
          }),
        /^Scene\.childEmit: no child Note with key "Badge"; children: Badge\[Badge\]$/
      )
    }))

  it.effect("childEmit names a feature child by its service", () =>
    Effect.gen(function*() {
      const Changed = UiSchema.TaggedEnum({ Changed: { to: Schema.String } })
      class Panel extends Feature.Service<Panel>()("Panel", {
        props: Schema.Struct({}),
        events: Changed
      }) {}
      const Page = Html.component({
        name: "Page",
        model: Schema.String,
        message: Schema.String
      })
        .make({
          init: () => "",
          update: (_, message) => message,
          view: (h, seen) =>
            h.div(
              h.p(seen),
              Panel.render(h, {
                key: "panel",
                fallback: () => h.i(),
                onEmit: (event) => event.to
              })
            )
        })
      const scene = yield* Scene.make(Page, {})
      scene.childEmit(Panel, "panel", { _tag: "Changed", to: "dark" }).expect(
        Locator.tag("p")
      ).toHaveText("dark")
      assert.throws(
        () =>
          Scene.start(Page, {}).childEmit(Badge, "panel", {
            _tag: "Opened",
            count: 1
          }),
        /^Scene\.childEmit: no child Badge with key "panel"; children: Panel\[panel\]$/
      )
    }))

  it.effect("child steps find a child without a key by its component", () =>
    Effect.gen(function*() {
      const Page = Html.component({
        name: "Page",
        model: Schema.String,
        message: Schema.String
      })
        .make({
          init: () => "",
          update: (_, message) => message,
          view: (h, seen) =>
            h.div(
              h.p(seen),
              Note(h, { onEmit: () => "note", onFailure: () => "note failed" }),
              Badge(h, {
                onEmit: () => "badge",
                onFailure: () => "badge failed",
                fallback: () => h.text("no badge")
              })
            )
        })
      const scene = yield* Scene.make(Page, {})
      scene.childEmit(Badge, { _tag: "Opened", count: 1 }).expect(
        Locator.tag("p")
      )
        .toHaveText("badge")
        .childFailure(Badge, Cause.fail("boom")).expect(Locator.tag("p"))
        .toHaveText("badge failed")
      assert.deepStrictEqual(
        Scene.fallback(scene.view, Badge, AsyncResult.initial()),
        { _tag: "Text", text: "no badge" }
      )
      assert.throws(
        () =>
          Scene.start(Page, {}).childEmit(Badge, "b", {
            _tag: "Opened",
            count: 1
          }),
        /^Scene\.childEmit: no child Badge with key "b"; children: Note\[\], Badge\[\]$/
      )
    }))

  describe("children in headless closures", () => {
    const Toggled = UiSchema.TaggedEnum({ Toggled: {} })
    const Disclosure = Html.component({
      name: "Disclosure",
      model: Schema.Boolean,
      message: Toggled
    })
      .make({
        init: () => false,
        update: ($) => !$.model,
        parts: (_, open) => ({ open })
      })
    const state = (open: boolean) => (open ? "open" : "closed")

    it("givenChild sets the Model of the child it selects, and no other at another path", () => {
      const Page = Html.component({
        name: "Page",
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) =>
          Disclosure(h, {
            key: "outer",
            view: (outerDisclosure) =>
              h.div(
                h.p(state(outerDisclosure.open)),
                Disclosure(h, {
                  key: "inner",
                  view: (innerDisclosure) => h.p(state(innerDisclosure.open))
                })
              )
          })
      })
      const texts = (scene: Scene.Steps.Any) => scene.all(Locator.tag("p")).map((node) => Locator.textOf(node))
      assert.deepStrictEqual(
        texts(Scene.start(Page, {}).givenChild(Disclosure, "outer", true)),
        ["open", "closed"]
      )
      assert.deepStrictEqual(
        texts(Scene.start(Page, {}).givenChild(Disclosure, "inner", true)),
        ["closed", "open"]
      )
    })

    it("Scene.fallback checks a child's paths in the view that declared it", () => {
      const Page = Html.component({
        name: "Page",
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) =>
          h.div(
            Disclosure(h, { key: "a", view: () => Badge(h, {}) }),
            Disclosure(h, { key: "b", view: () => Badge(h, {}) }),
            Note(h, { fallback: () => h.text("no note") })
          )
      })
      const view = Scene.start(Page, {}).view
      assert.deepStrictEqual(
        Scene.fallback(view, Note, AsyncResult.initial()),
        { _tag: "Text", text: "no note" }
      )
      // The root of a closure is declared by the closure, not by the view beside it.
      const Root = Html.component({
        name: "Root",
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) =>
          h.div(
            Badge(h, {}),
            Disclosure(h, {
              view: () => Note(h, { fallback: () => Badge(h, {}) })
            })
          )
      })
      const fallback = Scene.fallback(
        Scene.start(Root, {}).view,
        Note,
        AsyncResult.initial()
      )
      assert.strictEqual((fallback as View.Child<never, any>).component, Badge)
    })

    it("givenChild in one scene uses that scene's path for a child node another scene shows", () => {
      // One cached child node: Top shows it in its own view, Nested in a closure.
      let cached: View.Child<never, any> | undefined
      const inner = (h: View.Helper<never, unknown>) =>
        cached ??= Disclosure(h, {
          key: "inner",
          view: (disclosure) => h.el("p", state(disclosure.open))
        })
      const page = (name: string, nested: boolean) =>
        Component.define({
          name,
          model: Schema.Null,
          message: Schema.Never
        }).make({
          init: () => null,
          update: ($) => $.model,
          view: (h) =>
            nested
              ? Disclosure(h, { key: "outer", view: () => inner(h) })
              : h.el("div", inner(h))
        })
      const top = Scene.start(page("Top", false), {})
      void top.view
      void Scene.start(page("Nested", true), {}).view
      top.givenChild(Disclosure, "inner", true).expect(Locator.tag("p"))
        .toHaveText("open")
    })
  })

  it.effect("childFailure sends what onFailure maps, and does nothing without one", () =>
    Effect.gen(function*() {
      const scene = yield* Scene.make(Note, {})
      scene.childFailure(Badge, "Badge", Cause.fail("boom")).expect(status)
        .toHaveText("")
    }))

  describe("mounts", () => {
    const Measure = Mount.make(
      "Measure",
      { args: { id: Schema.String } },
      (node: HTMLElement) => Effect.sync(() => node.clientWidth)
    )
    const Hello = Mount.make(
      "Hello",
      { args: {} },
      () => Effect.succeed(Component.noop)
    )
    const Rows = Html.component({
      name: "Rows",
      props: Schema.Struct({ shown: Schema.Boolean }),
      model: Schema.Array(Schema.String),
      message: Schema.String
    }).make({
      init: (): ReadonlyArray<string> => [],
      update: ($, message) => [...$.model, message],
      view: (h, log) =>
        h.div(
          h.props.shown && h.ul.onMount(Hello()).children(
            ["a", "b"].map((id) =>
              h.li.key(id).onMount(
                Measure({ id }).pipe(Mount.map((width) => `${id} is ${width}`))
              ).children(id)
            )
          ),
          h.p(log.join(", ")),
          h.button.on("click", "clicked").children("go")
        )
    })
    const log = Locator.tag("p")
    const go = Locator.tag("button")

    it.effect("mounted ends the one mount matching a definition or its args, through the view's Mount.map", () =>
      Effect.gen(function*() {
        const scene = yield* Scene.make(Rows, { shown: true })
        assert.throws(
          () => scene.mounted(Measure, 40),
          /^Scene\.mounted: 2 rendered mounts match Measure; mounts: Hello\(\{\}\), Measure\(\{"id":"a"\}\), Measure\(\{"id":"b"\}\); pass a locator first to pick the mount on one element$/
        )
        assert.throws(
          () => scene.expectMount(Measure({ id: "c" })),
          /^Scene\.expectMount: no rendered mount matches Measure\(\{"id":"c"\}\)/
        )
        scene.mounted(Measure({ id: "b" }), 40).mounted(
          Measure({ id: "a" }),
          20
        )
          .mounted(Hello)
          .expect(log).toHaveText("b is 40, a is 20")
      }))

    it.effect("a new mount blocks a message step and the end of make until a step names it, and ends once", () =>
      Effect.gen(function*() {
        const scene = Scene.start(Rows, { shown: true })
        assert.throws(
          () => scene.click(go),
          /^Scene\.click: earlier work isn't settled or acknowledged:\n {2}- the mount Hello\(\{\}\) on <ul> started/
        )
        const message = yield* defect(Effect.gen(function*() {
          const scene = yield* Scene.make(Rows, { shown: true })
          scene.mounted(Hello)
        }))
        assert.match(
          message,
          /^Scene\.make: the test ends with work not settled or acknowledged:\n {2}- the mount Measure\(\{"id":"a"\}\) on <li> started/
        )
        scene.mounted(Hello).expectMount(Measure({ id: "a" })).expectMount(
          Measure({ id: "b" })
        ).click(go)
        assert.throws(
          () => scene.mounted(Hello),
          /^Scene\.mounted: the mount Hello\(\{\}\) already ended/
        )
      }))

    it.effect("a step that removes a mount nothing named throws, and given makes the view's mounts new", () =>
      Effect.gen(function*() {
        const ack = (scene: Scene.Steps<typeof Rows>) =>
          scene.mounted(Hello).expectMount(Measure({ id: "a" })).expectMount(
            Measure({ id: "b" })
          )
        assert.throws(
          () => Scene.start(Rows, { shown: true }).props({ shown: false }),
          /^Scene\.props: the step removed a mount nothing acknowledged:\n {2}- Hello\(\{\}\) on <ul>/
        )
        // A patch keeps a mount running, acknowledged: removing it then is fine.
        const scene = yield* Scene.make(Rows, { shown: true })
        ack(scene).click(go).props({ shown: false })
        const message = yield* defect(Effect.gen(function*() {
          const scene = yield* Scene.make(Rows, { shown: true })
          ack(scene).given(["x"])
        }))
        assert.match(
          message,
          /^Scene\.make: .*\n {2}- the mount Hello\(\{\}\) on <ul> started/
        )
      }))

    it.effect("an unkeyed element's mount keeps running while a conditional sibling before it comes and goes", () =>
      Effect.gen(function*() {
        const Notice = Html.component({
          name: "Notice",
          props: Schema.Struct({ shown: Schema.Boolean }),
          model: Schema.Null,
          message: Schema.Never
        }).make({
          init: () => null,
          update: ($) => $.model,
          view: (h) => h.div(h.props.shown && h.p("notice"), h.ul.onMount(Hello()))
        })
        const scene = yield* Scene.make(Notice, { shown: true })
        scene.mounted(Hello).props({ shown: false }).props({ shown: true })
      }))

    it.effect("an unkeyed element doesn't take over a keyed child's fallback of the same tag", () =>
      Effect.gen(function*() {
        const Page = Html.component({
          name: "Page",
          model: Schema.Boolean,
          message: Schema.Boolean
        }).make({
          init: () => true,
          update: (_, shown) => shown,
          view: (h, shown) =>
            h.section(
              h.button.on("click", false).children("hide"),
              shown
                ? [
                  h.p("notice"),
                  Badge(h, { key: "b", fallback: () => h.ul.onMount(Hello()) })
                ]
                : h.ul.onMount(Hello())
            )
        })
        const scene = yield* Scene.make(Page, {})
        scene.childFailure(Badge, "b", Cause.fail("boom")).mounted(Hello).click(
          Locator.tag("button")
        ).mounted(Hello)
      }))

    it.effect("a headless child's fallback starts its own mounts, which then keep running", () =>
      Effect.gen(function*() {
        const Wrapper = Component.define({
          name: "Wrapper",
          model: Schema.Null,
          message: Schema.Never
        })
          .make({ init: () => null, update: ($) => $.model, parts: () => ({}) })
        const Page = Html.component({
          name: "Page",
          model: Schema.Number,
          message: Schema.Boolean
        }).make({
          init: () => 0,
          update: ($) => $.model + 1,
          view: (h, count) =>
            h.section(
              h.button.on("click", true).children(String(count)),
              Wrapper(h, {
                key: "b",
                view: () => h.ul.onMount(Hello()),
                fallback: () => h.ul.onMount(Hello())
              })
            )
        })
        const scene = yield* Scene.make(Page, {})
        scene.mounted(Hello).childFailure(Wrapper, "b", Cause.die("boom"))
          .mounted(Hello).click(Locator.tag("button"))
      }))

    it.effect("a root headless child with a new key is a new child, so its mounts are new, its view node cached or not", () =>
      Effect.gen(function*() {
        const Wrapper = Component.define({
          name: "Wrapper",
          model: Schema.Null,
          message: Schema.Never
        })
          .make({ init: () => null, update: ($) => $.model, parts: () => ({}) })
        const rootOf = (cache: boolean) => {
          let cached: View.Node<never> | undefined
          return Html.component({
            name: "Root",
            props: Schema.Struct({ childKey: Schema.String }),
            model: Schema.Null,
            message: Schema.Never
          }).make({
            init: () => null,
            update: ($) => $.model,
            view: (h) => {
              const fresh = View.build(h.div.onMount(Hello()), [])
              const tree = cache ? cached ??= fresh : fresh
              return Wrapper(h, { key: h.props.childKey, view: () => tree })
            }
          })
        }
        for (const Root of [rootOf(false), rootOf(true)]) {
          // The same key patches the child: its mount keeps running, acknowledged.
          const scene = yield* Scene.make(Root, { childKey: "a" })
          scene.expectMount(Hello()).props({ childKey: "a" })
          const message = yield* defect(Effect.gen(function*() {
            const scene = yield* Scene.make(Root, { childKey: "a" })
            scene.expectMount(Hello()).props({ childKey: "b" })
          }))
          assert.match(
            message,
            /^Scene\.make: .*\n {2}- the mount Hello\(\{\}\) on <div> started/
          )
        }
      }))

    it.effect("args compare by their Schema, and a redacted arg stays out of the failure message", () =>
      Effect.gen(function*() {
        const Connect = Mount.make(
          "Connect",
          { args: { token: Schema.Redacted(Schema.String) } },
          () => Effect.succeed(Component.noop)
        )
        const Socket = Html.component({
          name: "Socket",
          model: Schema.Null,
          message: Schema.Never
        })
          .make({
            init: () => null,
            update: ($) => $.model,
            view: (h) => h.div.onMount(Connect({ token: Redacted.make("secret") }))
          })
        const scene = yield* Scene.make(Socket, {})
        const error = assert.throws(() => scene.expectMount(Connect({ token: Redacted.make("other") })))
        assert.include(String(error), "no rendered mount matches Connect(")
        assert.notInclude(String(error), "secret")
        assert.notInclude(String(error), "other")
        // Two Redacted values aren't Equal, but the Schema's equivalence compares what they hold.
        scene.expectMount(Connect({ token: Redacted.make("secret") }))
      }))

    it.effect("only the scene's component's mounts count: a part's it owns and its slot content's, not a headless child's", () =>
      Effect.gen(function*() {
        const Place = Mount.make(
          "Place",
          { args: {} },
          (node: HTMLElement) => Effect.sync(() => node.clientWidth)
        )
        const Anchor = Html.component({
          name: "Anchor",
          model: Schema.Number,
          message: Schema.Number
        })
          .make({
            init: () => 0,
            update: (_, width) => width,
            parts: (p, width) => ({
              width,
              anchor: p.part(
                "button",
                (b) => b.onMount(Place().pipe(Mount.map((width) => width * 2)))
              )
            })
          })
        const anchor = yield* Scene.make(
          Anchor,
          {},
          {
            elements: Html,
            view: (anchor, h) =>
              h.div(
                anchor.anchor(h.button).children("target"),
                h.p(String(anchor.width))
              )
          }
        )
        anchor.mounted(Place, 21).expect(Locator.tag("p")).toHaveText("42")
        const Frame = Html.component({
          name: "Frame",
          model: Schema.Null,
          message: Schema.Never,
          slots: ["body"]
        }).make({
          init: () => null,
          update: ($) => $.model,
          view: (h) => h.section(h.slots.body)
        })
        const Page = Html.component({
          name: "Page",
          model: Schema.String,
          message: Schema.String
        })
          .make({
            init: () => "",
            update: (_, message) => message,
            view: (h, seen) =>
              h.div(
                Frame(h, {
                  key: "frame",
                  slots: {
                    body: h.div.onMount(
                      Measure({ id: "body" }).pipe(Mount.map(String))
                    )
                  }
                }),
                Anchor(h, {
                  key: "anchor",
                  view: (anchor) => anchor.anchor(h.button).children("go")
                }),
                h.p(seen)
              )
          })
        const page = yield* Scene.make(Page, {})
        page.mounted(Measure, 42).expect(Locator.tag("p")).toHaveText("42")
        const frame = yield* Scene.make(Frame, {}, {
          slots: (h) => ({ body: h.div.onMount(Hello()) })
        })
        assert.throws(
          () => frame.mounted(Hello),
          /no rendered mount matches Hello; mounts: nothing/
        )
      }))

    it.effect("a locator disambiguates identical mounts in expectMount and mounted", () =>
      Effect.gen(function*() {
        const Reveal = Mount.make("Reveal", { args: {} }, () => Effect.succeed("shown"))
        const Gallery = Html.component({
          name: "Gallery",
          model: Schema.String,
          message: Schema.String
        }).make({
          init: () => "",
          update: (_, message) => message,
          view: (h, log) =>
            h.div(
              h.img.attr("src", "/a.jpg").onMount(Reveal().pipe(Mount.map((state) => `a:${state}`))),
              h.img.attr("src", "/b.jpg").onMount(Reveal().pipe(Mount.map((state) => `b:${state}`))),
              h.img.attr("src", "/c.jpg"),
              h.p(log)
            )
        })
        const scene = yield* Scene.make(Gallery, {})
        assert.throws(
          () => scene.expectMount(Reveal()),
          /^Scene\.expectMount: 2 rendered mounts match Reveal\(\{\}\); mounts: Reveal\(\{\}\), Reveal\(\{\}\); pass a locator first to pick the mount on one element$/
        )
        assert.throws(
          () => scene.expectMount(Locator.attr("src", "/c.jpg"), Reveal()),
          /^Scene\.expectMount: no rendered mount on \[src="\/c\.jpg"\] matches Reveal\(\{\}\)/
        )
        scene
          .expectMount(Locator.attr("src", "/a.jpg"), Reveal())
          .mounted(Locator.attr("src", "/b.jpg"), Reveal, "shown")
          .expect(Locator.tag("p")).toHaveText("b:shown")
      }))
  })

  it("has no send, no Model and no query results", () => {
    const scene = Scene.start(Note, {})
    assert.isUndefined((scene as any).send)
    assert.isUndefined((scene as any).model)
    assert.notProperty(scene.current, "model")
    assert.notProperty(scene.current, "results")
    assert.notProperty(scene.current, "queries")
  })

  it.effect("lists the queries on the record from make, current and check", () =>
    Effect.gen(function*() {
      const names = (record: Scene.Scene<any, any, any, any>) => record.queryInfo().map((info) => info.name)
      const scene = yield* Scene.make(Note, {})
      assert.deepStrictEqual(names(scene.current), ["author"])
      assert.deepStrictEqual(scene.queryInfo, scene.current.queryInfo())
      scene.check((scene) => assert.deepStrictEqual(names(scene), ["author"]))
      // A scene's cursor has no query results either: they are a story's.
      assert.isUndefined((scene as any).results)
      assert.isUndefined((scene as any).queries)
    }))

  describe("expectLazyReused", () => {
    const Row = Schema.Struct({ id: Schema.String })
    const GridModel = Schema.Struct({
      rows: Schema.Array(Row),
      shifts: Schema.Array(Schema.Number),
      weekStart: Schema.String
    })
    const initialGrid = {
      rows: [{ id: "r1" }, { id: "r2" }, { id: "r3" }],
      shifts: [8],
      weekStart: "2026-11-23"
    }
    const nameCell = (h: Html.H<never>, row: typeof Row.Type) => h.span(row.id)
    const hoursCell = (
      h: Html.H<never>,
      row: typeof Row.Type,
      shifts: ReadonlyArray<number>,
      weekStart: string
    ) => h.li.key(row.id).children(`${row.id}:${shifts.length}:${weekStart}`)
    const grid = (
      view: (
        h: Html.H<never>,
        model: typeof GridModel.Type
      ) => View.Content<never, any>
    ) =>
      Html.component({
        name: "Grid",
        model: GridModel,
        message: Schema.Never
      }).make({ init: () => initialGrid, update: ($) => $.model, view })

    it.effect("passes on stable reuse with defaulted shared reads and throws when h.lazy is never called", () =>
      Effect.gen(function*() {
        const ThemeDef = Component.define({
          name: "Theme",
          model: Schema.Struct({ tone: Schema.String }),
          message: Schema.Never,
          shares: ({ model }) => ({ tone: model.tone })
        })
        const Light = ThemeDef.make({
          init: () => ({ tone: "light" }),
          update: ($) => $.model,
          parts: () => ({})
        })
        const Dark = ThemeDef.make({
          init: () => ({ tone: "dark" }),
          update: ($) => $.model,
          parts: () => ({})
        })
        const themedCell = <M>(
          h: Html.H<M>,
          row: typeof Row.Type,
          shifts: ReadonlyArray<number>,
          weekStart: string,
          theme: { readonly tone: string }
        ) =>
          h.li.key(row.id).attr("data-tone", theme.tone).children(
            `${row.id}:${shifts.length}:${weekStart}`
          )
        const Grid = Html.component({
          name: "StableGrid",
          model: GridModel,
          message: Schema.Literal("load"),
          reads: {
            maybe: { owner: Light, optional: true },
            light: Light,
            dark: Dark
          }
        }).make({
          init: () => ({ rows: [], shifts: [], weekStart: "" }),
          update: () => initialGrid,
          view: (h, model) =>
            h.div(
              h.button.on("click", "load").children("load"),
              h.span(h.reads.maybe === undefined ? "none" : h.reads.maybe.tone),
              h.ul(
                model.rows.map((row) =>
                  h.lazy(
                    themedCell,
                    row,
                    h.reads.dark.tone === "dark"
                      ? model.shifts
                      : [...model.shifts],
                    model.weekStart,
                    h.reads.light
                  )
                )
              )
            )
        })
        const scene = yield* Scene.make(Grid, {})
        scene.click("load")
          .expectLazyReused()
          .expect(Locator.tag("span")).toHaveText("none")
          .expect(Locator.tag("li")).toHaveCount(3)

        assert.throws(
          () => Scene.start(grid((h) => h.p("plain")), {}).expectLazyReused(),
          /Scene\.expectLazyReused:.*h\.lazy/i
        )
      }))

    it("reports each miss reason and groups repeated misses across rows", () => {
      const unstable = String(
        assert.throws(
          () =>
            Scene.start(
              grid((h, model) =>
                h.ul(
                  model.rows.map((row) => h.lazy(hoursCell, row, [...model.shifts], model.weekStart))
                )
              ),
              {}
            ).expectLazyReused(),
          /Scene\.expectLazyReused:/
        )
      )
      assert.match(unstable, /hoursCell.*argument 1\b.*\b3\b/i)
      assert.strictEqual(unstable.match(/hoursCell/g)?.length, 1)

      let render = 0
      const optCell = (
        h: Html.H<never>,
        row: typeof Row.Type,
        extra?: string
      ) => h.li(extra ?? row.id)
      const arity = String(
        assert.throws(
          () =>
            Scene.start(
              grid((h, model) =>
                h.ul(
                  render++ % 2 === 0
                    ? h.lazy(optCell, model.rows[0]!)
                    : h.lazy(optCell, model.rows[0]!, undefined)
                )
              ),
              {}
            ).expectLazyReused(),
          /Scene\.expectLazyReused:/
        )
      )
      assert.match(arity, /optCell.*argument 1\b/i)

      const cases: ReadonlyArray<
        readonly [
          (
            h: Html.H<never>,
            model: typeof GridModel.Type
          ) => View.Content<never, any>,
          RegExp
        ]
      > = [
        [
          (h, model) =>
            h.div(
              model.rows.map((row) =>
                h.div(
                  h.lazy(nameCell, row),
                  h.lazy(hoursCell, row, model.shifts, model.weekStart)
                )
              )
            ),
          /hoursCell.*first argument.*(shared|already|used)/i
        ],
        [
          (h, model) => {
            const rowView = (h: Html.H<never>, row: typeof Row.Type) => h.li(row.id)
            return h.ul(model.rows.map((row) => h.lazy(rowView, row)))
          },
          /rowView.*function changed/i
        ],
        [
          (h, model) =>
            h.ul(
              model.rows.map((row) => h.lazy(hoursCell, { ...row }, model.shifts, model.weekStart))
            ),
          /hoursCell.*no (prior |previous )?entry/i
        ]
      ]
      for (const [view, expected] of cases) {
        assert.throws(
          () => Scene.start(grid(view), {}).expectLazyReused(),
          expected
        )
      }
    })
  })
})
