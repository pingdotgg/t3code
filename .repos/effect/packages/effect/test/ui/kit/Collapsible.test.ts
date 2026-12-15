import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { type Component, type Mount, View } from "effect/ui"
import { Html } from "effect/ui/html"
import { Collapsible, type CollapsibleProps } from "effect/ui/kit"
import { Locator, Scene, Story } from "effect/ui/testing"

type Parts = Component.Headless.Parts<typeof Collapsible>
type H = View.Helper<never, CollapsibleProps> & View.Tags<Html.Elements, never>

const standIn = {
  elements: Html,
  view: (collapsible: Parts, h: H) =>
    collapsible.root(h.div.class("root")).children(
      collapsible.trigger(h.button.class("trigger")).children("Details"),
      collapsible.panel(h.div.class("panel"))?.children("Content")
    )
}

const root = Locator.attr("class", "root")
const trigger = Locator.attr("class", "trigger")
const panel = Locator.attr("class", "panel")
const h = View.makeHelper<never, {}, Html.Elements>({}, Html)

type TrackPanel = Mount.Issued<unknown, never, never, unknown>
const tracked = (
  scene: { readonly get: (locator: Locator.Locator) => Locator.Node }
): TrackPanel =>
  (scene.get(panel) as unknown as View.Element<unknown>).owned?.find((layer) => layer.mount !== undefined)
    ?.mount as unknown as TrackPanel

const parts = (props: CollapsibleProps) =>
  Story.parts(Collapsible, {
    model: {
      mounted: false,
      started: false,
      ending: false,
      size: null,
      instant: false,
      openOnLoad: false
    },
    props
  })

describe("Collapsible", () => {
  it.effect("toggles on press, links aria-controls, ignores disabled, and honors keepMounted and hiddenUntilFound", () =>
    Effect.gen(function*() {
      const scene = yield* Scene.make(Collapsible, { open: false }, standIn)
      assert.isUndefined(scene.query(panel))
      assert.deepInclude(scene.get(trigger).attrs, {
        type: "button",
        "aria-expanded": "false"
      })
      assert.isUndefined(scene.get(trigger).attrs?.["aria-controls"])
      assert.deepInclude(scene.get(root).attrs, { "data-closed": "" })

      scene.click(trigger).emitted({
        _tag: "Toggled",
        open: true,
        reason: "trigger-press"
      })
      assert.isUndefined(scene.query(panel))

      scene.props({ open: true })
      scene.expectMount(tracked(scene))
      const id = scene.get(panel).attrs?.id
      assert.isString(id)
      assert.deepInclude(scene.get(trigger).attrs, {
        "aria-expanded": "true",
        "aria-controls": id,
        "data-panel-open": ""
      })
      scene.click(trigger).emitted({
        _tag: "Toggled",
        open: false,
        reason: "trigger-press"
      })

      const disabled = yield* Scene.make(Collapsible, {
        open: false,
        disabled: true,
        keepMounted: true
      }, standIn)
      disabled.expectMount(tracked(disabled))
      assert.deepInclude(disabled.get(trigger).attrs, {
        disabled: "",
        "data-disabled": ""
      })
      assert.deepInclude(disabled.get(root).attrs, { "data-disabled": "" })
      assert.deepInclude(disabled.get(panel).attrs, {
        hidden: "",
        "data-closed": "",
        "data-disabled": ""
      })
      assert.isUndefined(disabled.get(panel).attrs?.["data-starting-style"])
      disabled.click(trigger)
      assert.deepStrictEqual(disabled.current.emitted, [])

      const css = yield* Scene.make(
        Collapsible,
        { open: false, keepMounted: "css" },
        standIn
      )
      css.expectMount(tracked(css))
      assert.deepInclude(css.get(panel).attrs, { "data-closed": "" })
      assert.isUndefined(css.get(panel).attrs?.hidden)
      assert.isUndefined(css.get(panel).attrs?.inert)
      assert.isUndefined(css.get(panel).attrs?.["data-starting-style"])

      const untilFound = yield* Scene.make(
        Collapsible,
        { open: false, keepMounted: true, hiddenUntilFound: true },
        standIn
      )
      untilFound.expectMount(tracked(untilFound))
      assert.deepInclude(untilFound.get(panel).attrs, {
        hidden: "until-found",
        "data-starting-style": ""
      })
      assert.isUndefined(untilFound.get(panel).attrs?.inert)
      untilFound.props({
        open: false,
        keepMounted: "css",
        hiddenUntilFound: true
      })
      assert.strictEqual(untilFound.get(panel).attrs?.hidden, "until-found")

      const closing = yield* Scene.make(
        Collapsible,
        { open: true, holdExit: true },
        standIn
      )
      closing.expectMount(tracked(closing))
      assert.isUndefined(closing.get(panel).attrs?.inert)
      closing.props({ open: false, holdExit: true })
      assert.strictEqual(closing.get(panel).attrs?.inert, "")
      assert.isUndefined(closing.get(panel).attrs?.hidden)
      closing.props({ open: true, holdExit: true })
      assert.isUndefined(closing.get(panel).attrs?.inert)
    }))

  it("repoints a trigger built before the panel to the consumer's panel id, with or without root, on the button itself", () => {
    const generated = View.build(parts({ open: true }).panel(h.div)!, []).attrs
      .id!
    for (
      const [withRoot, id, makePanel] of [
        [
          true,
          "shipping",
          (c: Parts) => c.panel(h.div.attr("id", "shipping"))
        ],
        [
          false,
          "shipping-after",
          (c: Parts) => c.panel(h.div)?.attr("id", "shipping-after")
        ],
        [
          false,
          "shipping-hook",
          (c: Parts) => c.panel(h.div.forward((panel) => panel.attr("id", "shipping-hook")))
        ]
      ] as const
    ) {
      const collapsible = parts({ open: true })
      const container = withRoot ? collapsible.root(h.div) : h.section
      const node = View.build(
        container.children(
          h.h3.children(
            collapsible.trigger(
              h.button.forward((button) =>
                h.span
                  .class("wrapper")
                  .children(button.attr("aria-controls", "elsewhere"))
              )
            )
          ),
          h.button.attr("aria-controls", generated),
          makePanel(collapsible)
        ),
        []
      )
      const wrapper = (node.children[0] as View.Element<never>)
        .children[0] as View.Element<never>
      assert.strictEqual(wrapper.attrs.class, "wrapper")
      assert.isUndefined(wrapper.attrs["aria-controls"])
      assert.strictEqual(
        (wrapper.children[0] as View.Element<never>).attrs["aria-controls"],
        `elsewhere ${id}`
      )
      assert.strictEqual(
        (node.children[1] as View.Element<never>).attrs["aria-controls"],
        generated
      )
      assert.strictEqual(
        (node.children[2] as View.Element<never>).attrs.id,
        id
      )
    }
  })

  it("root and panel accept any element while trigger requires button", () => {
    const collapsible = parts({ open: true })
    assert.strictEqual(
      View.build(collapsible.root(h.section), []).tag,
      "section"
    )
    assert.strictEqual(View.build(collapsible.panel(h.span)!, []).tag, "span")
    assert.throws(
      () => collapsible.trigger(h.div as any),
      /a part for <button> was given <div>/
    )
  })

  it("each part keeps the consumer's attributes and panel id, while its own win, present or absent", () => {
    const open = parts({ open: true })
    const closed = parts({ open: false, disabled: true, keepMounted: true })
    const consumer = (element: typeof h.div) =>
      element
        .class("mine")
        .attr("aria-label", "Shipping")
        .attr("data-open", "x")
        .attr("data-closed", "x")
        .attr("data-disabled", "x")
        .attr("data-starting-style", "x")
        .attr("data-ending-style", "x")

    for (const collapsible of [open, closed]) {
      const isOpen = collapsible === open
      const rootNode = View.build(collapsible.root(consumer(h.div)), [])
      assert.deepInclude(rootNode.attrs, {
        class: "mine",
        "aria-label": "Shipping"
      })
      assert.strictEqual(rootNode.attrs["data-open"], isOpen ? "" : undefined)
      assert.strictEqual(rootNode.attrs["data-closed"], isOpen ? undefined : "")
      assert.strictEqual(
        rootNode.attrs["data-disabled"],
        isOpen ? undefined : ""
      )
      assert.isUndefined(rootNode.attrs["data-ending-style"])

      const triggerNode = View.build(
        collapsible.trigger(
          h.button
            .class("mine")
            .attr("aria-label", "Shipping")
            .attr("type", "submit")
            .attr("disabled", "")
            .attr("aria-disabled", "true")
            .attr("aria-expanded" as string, "mixed")
            .attr("aria-controls", "elsewhere")
            .attr("data-panel-open", "x")
            .attr("data-disabled", "x")
            .attr("data-starting-style", "x")
            .attr("data-ending-style", "x")
        ),
        []
      )
      assert.deepInclude(triggerNode.attrs, {
        class: "mine",
        "aria-label": "Shipping",
        type: "button"
      })
      assert.strictEqual(triggerNode.attrs["aria-expanded"], String(isOpen))
      assert.strictEqual(
        triggerNode.attrs["data-panel-open"],
        isOpen ? "" : undefined
      )
      assert.strictEqual(
        triggerNode.attrs["data-disabled"],
        isOpen ? undefined : ""
      )
      assert.strictEqual(triggerNode.attrs.disabled, isOpen ? undefined : "")
      assert.isUndefined(triggerNode.attrs["aria-disabled"])
      assert.isUndefined(triggerNode.attrs["data-ending-style"])
      assert.strictEqual(
        triggerNode.attrs["data-starting-style"],
        isOpen ? "" : undefined
      )
      if (isOpen) {
        const controls = triggerNode.attrs["aria-controls"]?.split(" ") ?? []
        assert.include(controls, "elsewhere")
        assert.strictEqual(controls.length, 2)
      } else {
        assert.strictEqual(triggerNode.attrs["aria-controls"], "elsewhere")
      }

      const panelNode = View.build(
        collapsible.panel(
          consumer(h.div).attr("id", "shipping").attr("hidden", "x").attr(
            "inert",
            "x"
          ).attr(
            "style",
            "color:red;--collapsible-panel-height:1px"
          )
        )!,
        []
      )
      assert.deepInclude(panelNode.attrs, {
        class: "mine",
        "aria-label": "Shipping",
        id: "shipping"
      })
      assert.strictEqual(panelNode.attrs.hidden, isOpen ? undefined : "")
      assert.isUndefined(panelNode.attrs.inert)
      assert.strictEqual(panelNode.attrs["data-open"], isOpen ? "" : undefined)
      assert.strictEqual(
        panelNode.attrs["data-closed"],
        isOpen ? undefined : ""
      )
      assert.isUndefined(panelNode.attrs["data-ending-style"])
      assert.match(
        panelNode.attrs.style ?? "",
        /^color:red;--collapsible-panel-height:1px;--collapsible-panel-height:auto;/
      )
      if (isOpen) {
        assert.strictEqual(
          View.build(collapsible.trigger(h.button), []).attrs["aria-controls"],
          "shipping"
        )
        assert.strictEqual(
          View.build(
            collapsible.trigger(
              h.button.attr("aria-controls", "more\u00a0shipping")
            ),
            []
          )
            .attrs["aria-controls"],
          "more\u00a0shipping shipping"
        )
        assert.strictEqual(
          View.build(
            collapsible.trigger(h.button.attr("aria-controls", "\u00a0")),
            []
          ).attrs["aria-controls"],
          "\u00a0 shipping"
        )
      }
    }
  })
})
