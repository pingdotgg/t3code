import { assert, describe, it } from "@effect/vitest"
import { Cause, Effect, Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Locator, Scene, Story } from "effect/ui/testing"

const ProfileEvents = UiSchema.TaggedEnum({ Saved: { text: Schema.String } })
const Profile = Component.define({
  name: "Profile",
  props: Schema.Struct({ label: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
  events: ProfileEvents
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.el("p", "profile:" + h.props.label)
})

const RowEvents = UiSchema.TaggedEnum({ Removed: {} })
const Row = Component.define({
  name: "Row",
  props: Schema.Struct({ id: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
  events: RowEvents
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.el("li", "row:" + h.props.id)
})

const Preview = Component.define({ name: "Preview", model: Schema.Null, message: Schema.Never }).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.el("p", "preview")
})

const Panel = Component.define({ name: "Panel", model: Schema.Null, message: Schema.Never, slots: ["body"] }).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.el("section", h.slots.body)
})

const Msg = UiSchema.TaggedEnum({
  Show: { tab: Schema.String },
  Preview: { on: Schema.Boolean },
  Open: { id: Schema.String },
  Saved: { text: Schema.String },
  Removed: { id: Schema.String },
  Failed: {}
})
type Msg = typeof Msg.Type

const Settings = Component.define({
  name: "Settings",
  model: Schema.Struct({
    tab: Schema.String,
    previewing: Schema.Boolean,
    ids: Schema.Array(Schema.String),
    log: Schema.Array(Schema.String)
  }),
  message: Msg,
  children: ($) => ({
    profile: Component.child(Profile, {
      key: "form",
      props: { label: $.model.tab },
      onEmit: (event): Msg => Msg.Saved({ text: event.text + "@" + $.model.tab }),
      onFailure: (): Msg => Msg.Failed()
    }),
    preview: $.model.previewing ? Component.child(Preview, {}) : undefined,
    rows: Component.childMany(Row, {
      keys: $.model.ids,
      props: (key) => ({ id: key }),
      onEmit: (_, key) => Msg.Removed({ id: key })
    })
  })
}).make({
  init: () => ({ tab: "profile", previewing: false, ids: ["a"], log: [] }),
  update: ($, message) =>
    Msg.match(message, {
      Show: ({ tab }) => ({ ...$.model, tab }),
      Preview: ({ on }) => ({ ...$.model, previewing: on }),
      Open: ({ id }) => ({ ...$.model, ids: [...$.model.ids, id] }),
      Saved: ({ text }) => ({ ...$.model, log: [...$.model.log, "saved " + text] }),
      Removed: ({ id }) => ({ ...$.model, ids: $.model.ids.filter((other) => other !== id) }),
      Failed: () => ({ ...$.model, log: [...$.model.log, "failed"] })
    }),
  // The profile is placed inside a Panel's slot, so its place and its path differ.
  view: (h, model) =>
    h.el(
      "main",
      h.el("button").on("click", Msg.Show({ tab: model.tab === "profile" ? "billing" : "profile" })).children("toggle"),
      h.el("p", "log:" + model.log.join("|")),
      model.tab === "profile"
        ? Panel(h, { slots: { body: h.children.profile({ fallback: () => h.el("p", "profile failed") }) } })
        : h.el("p", "billing"),
      h.el("ul", model.ids.map((id) => h.children.rows(id)))
    )
})

describe("Story with bound children", () => {
  it("records what children binds and checks entries, keys and props with expectBound", () => {
    const s = Story.start(Settings, {})
    assert.deepStrictEqual(s.bound, [
      { name: "profile", child: "Profile", key: "form", path: "/Settings/Profile[form]", props: { label: "profile" } },
      { name: "rows", child: "Row", key: "a", path: "/Settings/Row[a]", props: { id: "a" } }
    ])
    s.expectBound({ profile: { key: "form", props: { label: "profile" } }, preview: undefined, rows: ["a"] })
      .send(Msg.Preview({ on: true }))
      .send(Msg.Open({ id: "b" }))
      .expectBound({ profile: {}, preview: { key: "" }, rows: ["a", { key: "b", props: { id: "b" } }] })
    assert.deepStrictEqual(s.current.bound().map(({ path }) => path), [
      "/Settings/Profile[form]",
      "/Settings/Preview[]",
      "/Settings/Row[a]",
      "/Settings/Row[b]"
    ])
    assert.throws(
      () => s.expectBound({ profile: { props: { label: "billing" } }, rows: ["b", "a"] }),
      `Story.expectBound: profile has other props, preview is bound, rows is bound at keys ["a","b"], not ["b","a"]; bound: profile: Profile[form] {"label":"profile"}, preview: Preview[] {}, rows: Row[a] {"id":"a"}, rows: Row[b] {"id":"b"}`
    )
    assert.throws(
      () => s.expectBound({ profile: ["form"], preview: {}, rows: {}, gone: {} }),
      /profile is a child entry, not a childMany one, rows is a childMany entry: list its keys, gone isn't bound/
    )
  })

  it("childEmit and childFailure reach bound children through their binding's latest handlers", () => {
    const s = Story.start(Settings, {})
      .send(Msg.Show({ tab: "billing" }))
      .childEmit(Profile, "form", ProfileEvents.Saved({ text: "x" }))
      .childFailure(Profile, "form", Cause.fail("boom"))
      .childFailure(Row, "a", Cause.fail("boom"))
      .childEmit(Row, "a", RowEvents.Removed())
    assert.deepStrictEqual(s.model.log, ["saved x@billing", "failed"])
    assert.deepStrictEqual(s.model.ids, [])
    assert.throws(
      () => s.childEmit(Row, "a", RowEvents.Removed()),
      `Story.childEmit: /Settings binds no child Row with key "a"; bound: Profile[form]`
    )
    assert.throws(
      () => s.childEmit(Profile, ProfileEvents.Saved({ text: "x" })),
      /binds no child Profile without a key/
    )
  })

  it("throws when children binds one path twice", () => {
    const Twice = Component.define({
      name: "Twice",
      model: Schema.Null,
      message: Schema.Never,
      children: () => ({ one: Component.child(Preview, {}), two: Component.child(Preview, {}) })
    }).make({ init: () => null, update: ($) => $.model, view: (h) => h.children.one() })
    assert.throws(() => Story.start(Twice, {}).bound, "/Twice binds Preview[] twice")
  })
})

describe("Scene with bound children", () => {
  it.effect("child steps reach a bound child whether or not the view places it", () =>
    Effect.gen(function*() {
      const s = yield* Scene.make(Settings, {})
      s.childEmit(Profile, "form", ProfileEvents.Saved({ text: "x" }))
        .childEmit(Row, "a", RowEvents.Removed())
        .expect(Locator.text("row:a")).toBeAbsent()
        .click("toggle")
        .expect(Locator.text("profile:profile")).toBeAbsent()
        .childEmit(Profile, "form", ProfileEvents.Saved({ text: "y" }))
        .expect(Locator.text("log:saved x@profile|saved y@billing")).toExist()
      assert.throws(
        () => s.childEmit(Row, "a", RowEvents.Removed()),
        /Scene\.childEmit: no child Row with key "a"; children: Profile\[form\]/
      )
    }))

  it("a placed bound child is at its binder's path, whatever slot shows it", () => {
    const s = Scene.start(Settings, {})
      .click("toggle")
      .childFailure(Profile, "form", Cause.fail("boom"))
      .expect(Locator.text("log:failed")).toExist()
      .click("toggle")
    s.expect(Locator.text("profile failed")).toExist()
    assert.isUndefined(s.query(Locator.text("profile:profile")))
  })
})
