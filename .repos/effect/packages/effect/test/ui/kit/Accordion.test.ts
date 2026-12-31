import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { type Component, View } from "effect/ui"
import { Html } from "effect/ui/html"
import { Accordion, AccordionItem, type AccordionItemProps, type AccordionProps, Collapsible } from "effect/ui/kit"
import { Locator, Scene, Story } from "effect/ui/testing"

type ItemParts = Component.Headless.Parts<typeof AccordionItem>
type H =
  & View.Helper<never, AccordionItemProps>
  & View.Tags<Html.Elements, never>
type Shared = Component.Shared.Value<typeof Accordion>

const standIn = {
  elements: Html,
  view: (item: ItemParts, h: H) =>
    item.root(h.div.class("item")).children(
      item.header(h.h3.class("header")).children(
        item.trigger(h.button.class("trigger")).children("Question")
      ),
      item.panel(h.div.class("panel"))?.children("Answer")
    )
}

const itemRoot = Locator.attr("class", "item")
const header = Locator.attr("class", "header")
const trigger = Locator.attr("class", "trigger")
const panel = Locator.attr("class", "panel")
const h = View.makeHelper<never, {}, Html.Elements>({}, Html)

const shared = (value: Partial<Shared> = {}): Shared => ({
  value: [],
  disabled: false,
  keepMounted: false,
  hiddenUntilFound: false,
  orientation: "vertical",
  ...value
})

const itemScene = (props: AccordionItemProps, value: Partial<Shared> = {}) =>
  Effect.map(
    Scene.make(AccordionItem, props, standIn),
    (scene) => scene.shared(Accordion, shared(value))
  )

describe("Accordion", () => {
  it.effect("opens from the accordion's value, names its panel by its trigger, and forwards Settled", () =>
    Effect.gen(function*() {
      const scene = yield* itemScene({ value: "a", index: 2 })
      assert.isUndefined(scene.query(panel))
      assert.deepInclude(scene.get(trigger).attrs, {
        type: "button",
        "aria-expanded": "false",
        "data-index": "2"
      })
      assert.deepInclude(scene.get(itemRoot).attrs, {
        "data-closed": "",
        "data-index": "2"
      })
      assert.deepInclude(scene.get(header).attrs, {
        "data-closed": "",
        "data-orientation": "vertical"
      })

      scene.shared(
        Accordion,
        shared({ value: ["a"], orientation: "horizontal" })
      )
      const triggerId = scene.get(trigger).attrs?.id
      const panelId = scene.get(panel).attrs?.id
      assert.isString(triggerId)
      assert.deepInclude(scene.get(trigger).attrs, {
        "aria-expanded": "true",
        "aria-controls": panelId,
        "data-panel-open": "",
        "data-orientation": "horizontal"
      })
      assert.deepInclude(scene.get(panel).attrs, {
        role: "region",
        "aria-labelledby": triggerId,
        "data-open": "",
        "data-index": "2",
        "data-orientation": "horizontal"
      })
      assert.deepInclude(scene.get(header).attrs, { "data-open": "" })
      assert.match(
        scene.get(panel).attrs?.style ?? "",
        /--accordion-panel-height:var\(--collapsible-panel-height\);--accordion-panel-width:var\(--collapsible-panel-width\)/
      )

      scene.childEmit(Collapsible, { _tag: "Settled", open: true }).emitted({
        _tag: "Settled",
        open: true
      })

      scene.givenChild(Collapsible, {
        mounted: true,
        started: true,
        ending: true,
        size: null,
        instant: false,
        openOnLoad: false
      })
      assert.isUndefined(scene.get(panel).attrs?.inert)
      scene.shared(Accordion, shared({ value: [] }))
      assert.strictEqual(scene.get(panel).attrs?.inert, "")
      assert.isUndefined(scene.get(panel).attrs?.hidden)
      scene.shared(Accordion, shared({ value: ["a"] }))
      assert.isUndefined(scene.get(panel).attrs?.inert)
    }))

  it.effect("a disabled item or accordion asks for nothing, and the accordion's mount options reach the panel", () =>
    Effect.gen(function*() {
      const own = yield* itemScene({ value: "a", disabled: true }, {
        keepMounted: true
      })
      assert.deepInclude(own.get(trigger).attrs, {
        disabled: "",
        "data-disabled": ""
      })
      assert.deepInclude(own.get(header).attrs, { "data-disabled": "" })
      assert.deepInclude(own.get(panel).attrs, {
        hidden: "",
        "data-disabled": "",
        role: "region"
      })
      own.childEmit(Collapsible, {
        _tag: "Toggled",
        open: true,
        reason: "trigger-press"
      })
      assert.deepStrictEqual(own.current.emitted, [])

      const whole = yield* itemScene({ value: "a" }, {
        disabled: true,
        hiddenUntilFound: true
      })
      assert.deepInclude(whole.get(trigger).attrs, { disabled: "" })
      assert.deepInclude(whole.get(panel).attrs, { hidden: "until-found" })
      whole.childEmit(Collapsible, {
        _tag: "Toggled",
        open: true,
        reason: "find-in-page"
      })
      assert.deepStrictEqual(whole.current.emitted, [])

      const overridden = yield* itemScene({
        value: "a",
        keepMounted: false,
        hiddenUntilFound: false
      }, {
        keepMounted: true,
        hiddenUntilFound: true
      })
      assert.isUndefined(overridden.query(panel))
    }))

  it.effect("the root names the panel by its rendered trigger regardless of build order, and leaves it unlabelled without one", () =>
    Effect.gen(function*() {
      const scene = yield* itemScene({ value: "a" }, { value: ["a"] })
      scene.parts((item) => {
        const body = h.section.children(
          item.panel(
            h.div
              .attr("id", "panel-a")
              .forward((panel) =>
                h.div
                  .class("wrapper")
                  .children(panel.attr("aria-labelledby", "elsewhere"))
              )
          )
        )
        const node = View.build(
          item.root(h.div).children(
            item.header(h.h3).children(
              item.trigger(h.button.attr("id", "trigger-a"))
            ),
            body
          ),
          []
        )
        const triggerAttrs = ((node.children[0] as View.Element<never>)
          .children[0] as View.Element<never>).attrs
        const wrapper = (node.children[1] as View.Element<never>)
          .children[0] as View.Element<never>
        assert.strictEqual(wrapper.attrs.class, "wrapper")
        assert.isUndefined(wrapper.attrs["aria-labelledby"])
        assert.strictEqual(
          (wrapper.children[0] as View.Element<never>).attrs["aria-labelledby"],
          "elsewhere trigger-a"
        )
        assert.strictEqual(triggerAttrs["aria-controls"], "panel-a")
      })
      scene.parts((item) => {
        assert.isUndefined(
          View.build(item.panel(h.div)!, []).attrs["aria-labelledby"]
        )
      })
      scene.parts((item) => {
        item.trigger(h.button.attr("id", "unused"))
        const node = View.build(
          item.root(h.div).children(
            item.panel(h.div.class("panel")),
            item.panel(
              h.div.class("labelled").attr("aria-labelledby", "elsewhere")
            )
          ),
          []
        )
        assert.isUndefined(
          (node.children[0] as View.Element<never>).attrs["aria-labelledby"]
        )
        assert.strictEqual(
          (node.children[1] as View.Element<never>).attrs["aria-labelledby"],
          "elsewhere"
        )
      })
    }))

  it.effect("parts keep the consumer's attributes and ids while their own win, and reject other tags", () =>
    Effect.gen(function*() {
      const accordionAttrs = (props: AccordionProps) =>
        View.build(
          Story.parts(Accordion, { model: {}, props }).root(
            h.div.class("mine").attrs({
              "data-orientation": "x",
              "data-disabled": "x"
            })
          ),
          []
        ).attrs
      assert.deepStrictEqual(accordionAttrs({ value: [] }), {
        class: "mine",
        "data-orientation": "vertical"
      })
      assert.deepStrictEqual(
        accordionAttrs({
          value: [],
          disabled: true,
          orientation: "horizontal"
        }),
        {
          class: "mine",
          "data-orientation": "horizontal",
          "data-disabled": ""
        }
      )
      assert.throws(
        () =>
          Story.parts(Accordion, { model: {}, props: { value: [] } }).root(
            h.span as any
          ),
        /a part for <div> was given <span>/
      )

      const scene = yield* itemScene({ value: "a" }, { value: ["a"] })
      scene.parts((item) => {
        const stale = {
          "data-open": "x",
          "data-closed": "x",
          "data-disabled": "x",
          "data-index": "x",
          "data-orientation": "x"
        }
        const rootAttrs = View.build(item.root(h.div.class("mine").attrs(stale)), []).attrs
        assert.deepInclude(rootAttrs, {
          class: "mine",
          "data-open": "",
          "data-orientation": "vertical"
        })
        assert.isUndefined(rootAttrs["data-closed"])
        assert.isUndefined(rootAttrs["data-disabled"])
        assert.isUndefined(rootAttrs["data-index"])

        const headerAttrs = View.build(item.header(h.h3.class("mine").attrs(stale)), []).attrs
        assert.deepStrictEqual(headerAttrs, {
          class: "mine",
          "data-open": "",
          "data-orientation": "vertical"
        })

        const triggerNode = View.build(
          item.trigger(
            h.button.class("mine").attrs({
              ...stale,
              id: "question",
              "aria-expanded": "false"
            })
          ),
          []
        )
        assert.deepInclude(triggerNode.attrs, {
          class: "mine",
          id: "question",
          "aria-expanded": "true"
        })
        assert.isUndefined(triggerNode.attrs["data-index"])

        const panelNode = View.build(
          item.panel(
            h.div.class("mine").attrs({
              ...stale,
              id: "answer",
              role: "note",
              "aria-labelledby": "elsewhere",
              style: "color:red;--accordion-panel-height:1px"
            })
          )!,
          []
        )
        assert.deepInclude(panelNode.attrs, {
          class: "mine",
          id: "answer",
          role: "region",
          "aria-labelledby": "elsewhere question"
        })
        assert.isUndefined(panelNode.attrs["data-index"])
        assert.match(
          panelNode.attrs.style ?? "",
          /^color:red;--accordion-panel-height:1px;--accordion-panel-height:var/
        )

        assert.strictEqual(View.build(item.header(h.h2), []).tag, "h2")
        assert.strictEqual(View.build(item.header(h.h6), []).tag, "h6")
        assert.throws(
          () => item.root(h.span as any),
          /a part for <div> was given <span>/
        )
        assert.throws(() => item.header(h.div as any), /a part for <h1>/)
        assert.throws(
          () => item.trigger(h.div as any),
          /a part for <button> was given <div>/
        )
        assert.throws(
          () => item.panel(h.section as any),
          /a part for <div> was given <section>/
        )
      })
    }))
})
