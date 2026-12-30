// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import {
  VirtualList,
  type VirtualListEvents,
  type VirtualListProps,
  VirtualListScrollTarget,
  type VirtualListScrollTo
} from "effect/ui/kit"
import { click, container, tick } from "./utils/document.ts"

const itemSize = 20

const padding = (element: Element, side: "start" | "end") =>
  Number(
    new RegExp("padding-block-" + side + ":([\\d.]+)px").exec(
      element.getAttribute("style") ?? ""
    )?.[1] ?? 0
  )

const rect = (top: number, height: number, width = 300) => DOMRect.fromRect({ x: 0, y: top, width, height })

/** Places the list at `listTop` with `trailing` pixels after it in the scroller. */
const layout = (page = false, listTop = 0, trailing = 0) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const original = Element.prototype.getBoundingClientRect
      const windowScrollTo = window.scrollTo
      const height = page ? window.innerHeight : 100
      let stored = 0
      let hidden = false
      let after = trailing
      const scroller = () =>
        page
          ? document.documentElement
          : document.querySelector<HTMLElement>(".viewport")!
      const target = () => page ? window : scroller()
      const list = () => document.querySelector<HTMLElement>(".list")!
      const listHeight = () =>
        padding(list(), "start") +
        list().querySelectorAll(".item").length * itemSize +
        padding(list(), "end")
      // Exclude virtualized rows to isolate the `contentAlignment: "end"` fill.
      const fill = () =>
        padding(list(), "start") -
        Number(list().querySelector(".item")?.getAttribute("data-index") ?? 0) * itemSize
      const top = () =>
        hidden ? 0 : (stored = Math.max(
          0,
          Math.min(stored, listTop + listHeight() + after - height)
        ))
      Element.prototype.getBoundingClientRect = function(this: Element) {
        if (hidden) return rect(0, 0, 0)
        if (this.classList.contains("viewport")) return rect(0, 100)
        if (this.classList.contains("list")) {
          return rect(listTop - top(), listHeight())
        }
        if (this.classList.contains("item")) {
          return rect(
            listTop - top() + fill() +
              Number(this.getAttribute("data-index")) * itemSize,
            itemSize
          )
        }
        return original.call(this)
      }
      const relayout = () => target().dispatchEvent(new Event("scroll"))
      const install = () => {
        const element = scroller()
        Object.defineProperty(element, "clientHeight", {
          configurable: true,
          get: () => hidden ? 0 : height
        })
        // Browsers round scrollHeight to whole pixels.
        Object.defineProperty(element, "scrollHeight", {
          configurable: true,
          get: () => hidden ? 0 : Math.round(listTop + listHeight() + after)
        })
        Object.defineProperty(element, "scrollTop", {
          configurable: true,
          get: top,
          set: (value: number) => {
            if (hidden) return
            stored = value
            top()
          }
        })
        target().scrollTo = ((options: ScrollToOptions) => {
          element.scrollTop = options.top ?? top()
          setTimeout(relayout, 0)
        }) as typeof window.scrollTo
      }
      const scrollTo = (top: number) => {
        scroller().scrollTop = top
        relayout()
      }
      return {
        install,
        scrollTo,
        relayout,
        hide: (value: boolean) => void (hidden = value),
        setTrailing: (value: number) => void (after = value),
        scrollTop: top,
        original,
        windowScrollTo
      }
    }),
    ({ original, windowScrollTo }) =>
      Effect.sync(() => {
        Element.prototype.getBoundingClientRect = original
        window.scrollTo = windowScrollTo
        for (const key of ["clientHeight", "scrollHeight", "scrollTop"]) {
          Reflect.deleteProperty(document.documentElement, key)
        }
      })
  )

/**
 * Lays out a horizontal list in a 100px wide viewport, its items from the
 * inline start: the right edge in RTL, where `scrollLeft` runs negative.
 */
const sideways = (rtl: boolean) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const original = Element.prototype.getBoundingClientRect
      const windowScrollTo = window.scrollTo
      const width = 100
      let stored = 0
      let hidden = false
      const viewport = () => document.querySelector<HTMLElement>(".viewport")!
      const list = () => document.querySelector<HTMLElement>(".list")!
      const inlinePadding = (side: "start" | "end") =>
        Number(
          new RegExp("padding-inline-" + side + ":([\\d.]+)px").exec(
            list().getAttribute("style") ?? ""
          )?.[1] ?? 0
        )
      const listWidth = () =>
        inlinePadding("start") +
        list().querySelectorAll(".item").length * itemSize +
        inlinePadding("end")
      const start = () => (stored = Math.max(
        0,
        Math.min(stored, listWidth() - width)
      ))
      const listLeft = () => rtl ? width + start() - listWidth() : -start()
      Element.prototype.getBoundingClientRect = function(this: Element) {
        const box = (x: number, w: number) => DOMRect.fromRect({ x, y: 0, width: w, height: itemSize })
        if (hidden) return DOMRect.fromRect()
        if (this.classList.contains("viewport")) return box(0, width)
        if (this.classList.contains("list")) return box(listLeft(), listWidth())
        if (this.classList.contains("item")) {
          const index = Number(this.getAttribute("data-index"))
          return box(
            rtl
              ? listLeft() + listWidth() - (index + 1) * itemSize
              : listLeft() + index * itemSize,
            itemSize
          )
        }
        return original.call(this)
      }
      const relayout = () => viewport().dispatchEvent(new Event("scroll"))
      const install = () => {
        const element = viewport()
        const define = (key: string, descriptor: PropertyDescriptor) =>
          Object.defineProperty(element, key, {
            configurable: true,
            ...descriptor
          })
        define("clientWidth", { value: width })
        define("clientHeight", { value: itemSize })
        define("scrollHeight", { value: itemSize })
        define("scrollWidth", { get: listWidth })
        // The list's content box ends where it does, in RTL its start.
        Object.defineProperty(list(), "clientWidth", {
          configurable: true,
          get: listWidth
        })
        define("scrollLeft", {
          get: () => rtl ? -start() : start(),
          set: (value: number) => {
            stored = rtl ? -value : value
            start()
          }
        })
        element.scrollTo = ((options: ScrollToOptions) => {
          if (options.left !== undefined) element.scrollLeft = options.left
          setTimeout(relayout, 0)
        }) as typeof element.scrollTo
      }
      /** Scrolls to `offset` from the inline start. */
      const scrollTo = (offset: number) => {
        stored = offset
        relayout()
      }
      return {
        install,
        scrollTo,
        relayout,
        hide: (value: boolean) => void (hidden = value),
        setTrailing: (_value: number) => {},
        scrollTop: start,
        original,
        windowScrollTo
      }
    }),
    ({ original }) =>
      Effect.sync(() => {
        Element.prototype.getBoundingClientRect = original
      })
  )

const Steps = Effect.fnUntraced(function*(
  steps: ReadonlyArray<Partial<VirtualListProps>>,
  { footer = false, inline, listTop = 0, ownViewport = false, page = false, trailing }: {
    readonly footer?: boolean
    readonly listTop?: number
    readonly trailing?: number
    readonly ownViewport?: boolean
    readonly page?: boolean
    /** Lays the list out sideways, in this direction. */
    readonly inline?: "ltr" | "rtl"
  } = {}
) {
  const geometry = yield* (inline === undefined
    ? layout(page, listTop, trailing)
    : sideways(inline === "rtl"))
  const events: Array<VirtualListEvents> = []
  const Message = UiSchema.TaggedEnum({ Advanced: {} })
  const Demo = Html.component({
    name: "Demo",
    model: Schema.Struct({ step: Schema.Number }),
    message: Message
  }).make({
    init: () => ({ step: 0 }),
    update: { Advanced: ($) => ({ step: $.model.step + 1 }) },
    view: (h, model) =>
      h.div.children(
        h.button.class("next").on("click", Message.Advanced()).children("Next"),
        VirtualList(h, {
          props: { count: 1000, itemSize, ...steps[model.step] },
          onEmit: (event) => {
            events.push(event)
            return undefined
          },
          view: (virtualList) =>
            (ownViewport || page
              ? h.div.class("viewport").attr("style", "overflow-y:visible")
              : virtualList.viewport(h.div.class("viewport"))).children(
                virtualList.list(h.ul.class("list")).children(
                  virtualList.items.map((index) =>
                    virtualList.item({
                      element: h.li.class("item").key(
                        steps[model.step]?.keys?.[index] ?? String(index)
                      ),
                      index
                    }).children(
                      h.button.children("Item " + index)
                    )
                  )
                ),
                ...(footer ? [h.div.class("footer").children("Footer")] : [])
              )
        })
      )
  })
  const app = yield* container
  if (inline === "rtl") {
    app.setAttribute("dir", "rtl")
    app.style.direction = "rtl"
  }
  yield* BrowserHost.mountEffect(Demo, {}, app)
  geometry.install()
  yield* tick
  yield* tick
  const next = Effect.gen(function*() {
    click(app.querySelector(".next")!)
    yield* tick
    yield* tick
  })
  const indices = () =>
    Array.from(
      app.querySelectorAll(".item"),
      (item) => Number(item.getAttribute("data-index"))
    )
  const item = (index: number) => app.querySelector<HTMLElement>(`.item[data-index="${index}"]`)!
  return { ...geometry, next, indices, item, events }
})

const keysWith = (count: number, index: number, key: string) =>
  Array.from({ length: count }, (_, i) => (i === index ? key : "k" + i))

const toKey = (key: string, id?: string): VirtualListScrollTo => ({
  target: VirtualListScrollTarget.Key({ key }),
  ...(id === undefined ? {} : { id })
})

const span = (start: number, end: number) => Array.from({ length: end - start + 1 }, (_, i) => start + i)

/** Tracks observed elements so tests can fire `ResizeObserver` for a single target. */
const elementResizeObservers = Effect.acquireRelease(
  Effect.sync(() => {
    const original = Object.getOwnPropertyDescriptor(window, "ResizeObserver")
    const entries = new Map<object, readonly [Set<Element>, ResizeObserverCallback]>()
    Object.defineProperty(window, "ResizeObserver", {
      configurable: true,
      value: class {
        constructor(callback: ResizeObserverCallback) {
          entries.set(this, [new Set(), callback])
        }
        observe(target: Element) {
          entries.get(this)?.[0].add(target)
        }
        unobserve(target: Element) {
          entries.get(this)?.[0].delete(target)
        }
        disconnect() {
          entries.delete(this)
        }
      }
    })
    return {
      original,
      notify: (target: Element) => {
        for (const [targets, callback] of entries.values()) {
          if (targets.has(target)) callback([], undefined as never)
        }
      }
    }
  }),
  ({ original }) =>
    Effect.sync(() => {
      if (original === undefined) delete (window as { ResizeObserver?: unknown }).ResizeObserver
      else Object.defineProperty(window, "ResizeObserver", original)
    })
)

/** Holds animation frames. `settle` runs them 16ms apart until none is requested. */
const frames = Effect.acquireRelease(
  Effect.sync(() => {
    const { cancelAnimationFrame, requestAnimationFrame } = window
    const queued = new Map<number, FrameRequestCallback>()
    let last = 0
    let time = performance.now()
    window.requestAnimationFrame = (callback) => {
      queued.set(++last, callback)
      return last
    }
    window.cancelAnimationFrame = (id) => void queued.delete(id)
    const settle = Effect.promise(async () => {
      for (let frame = 0; frame < 300 && queued.size > 0; frame++) {
        const run = Array.from(queued.values())
        queued.clear()
        time = Math.max(time + 16, performance.now())
        for (const callback of run) callback(time)
        // The scroll events of the frame.
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    })
    return { settle, cancelAnimationFrame, requestAnimationFrame }
  }),
  ({ cancelAnimationFrame, requestAnimationFrame }) =>
    Effect.sync(() => {
      window.cancelAnimationFrame = cancelAnimationFrame
      window.requestAnimationFrame = requestAnimationFrame
    })
)

describe("VirtualList in a document", { concurrent: false }, () => {
  it.effect("keeps the focused item rendered while the list scrolls away from it", () =>
    Effect.gen(function*() {
      const { indices, item, scrollTo } = yield* Steps([{}])
      const button = item(2).querySelector("button")!
      button.focus()
      yield* tick

      scrollTo(1000)
      yield* tick
      assert.deepStrictEqual(indices(), [...span(1, 3), ...span(47, 57)])
      assert.strictEqual(document.activeElement, button)
      assert.strictEqual(item(47).style.marginBlockStart, "860px")

      button.blur()
      yield* tick
      assert.deepStrictEqual(indices(), span(47, 57))
    }))

  for (const inline of ["ltr", "rtl"] as const) {
    it.effect(`renders the items around the scroll position of a horizontal list (${inline})`, () =>
      Effect.gen(function*() {
        const { indices, scrollTo } = yield* Steps([{ horizontal: true }], {
          inline
        })
        scrollTo(1000)
        yield* tick
        assert.deepStrictEqual(indices(), span(47, 57))
        assert.strictEqual(
          document.querySelector<HTMLElement>(".list")!.style
            .paddingInlineStart,
          "940px"
        )
      }))
  }

  it.effect("lets the keyboard reach the viewport while its content overflows", () =>
    Effect.gen(function*() {
      const { next } = yield* Steps([{}, { count: 2 }])
      const viewport = document.querySelector(".viewport")!
      assert.strictEqual(viewport.getAttribute("tabindex"), "0")
      yield* next
      assert.strictEqual(viewport.getAttribute("tabindex"), "-1")
    }))

  it.effect("moves the focus from a removed item to the next one, the one before, then the viewport", () =>
    Effect.gen(function*() {
      const keys = Array.from({ length: 1000 }, (_, i) => "k" + i)
      const added = [...Array.from({ length: 100 }, (_, i) => "n" + i), ...keys]
      const { item, next, scrollTo } = yield* Steps([
        { keys },
        { keys: added },
        { keys: added.filter((key) => key !== "k1") },
        { keys: ["k0", "k2"] },
        { keys: ["k0"] },
        { keys: [] }
      ])
      const focusedKey = () => document.activeElement?.closest(".item")?.getAttribute("data-key")
      item(1).querySelector("button")!.focus()
      yield* tick
      yield* next
      scrollTo(10000)
      yield* tick
      yield* next
      assert.strictEqual(focusedKey(), "k2")
      yield* next
      yield* next
      assert.strictEqual(focusedKey(), "k0")
      yield* next
      assert.strictEqual(
        document.activeElement,
        document.querySelector(".viewport")
      )
    }))

  it.effect("moves the focus from the last item to the list without a viewport", () =>
    Effect.gen(function*() {
      const { item, next } = yield* Steps([{ count: 1 }, { count: 0 }], {
        ownViewport: true
      })
      item(0).querySelector("button")!.focus()
      yield* tick
      yield* next
      const list = document.querySelector<HTMLElement>(".list")!
      assert.strictEqual(document.activeElement, list)
      list.blur()
      assert.strictEqual(list.getAttribute("tabindex"), null)
    }))

  it.effect("scrolls with the nearest element that scrolls, once it starts to after the list mounts", () =>
    Effect.gen(function*() {
      const { indices, next, scrollTo, scrollTop } = yield* Steps([
        { scrollContainer: "nearest" },
        {
          scrollContainer: "nearest",
          scrollTo: { target: VirtualListScrollTarget.Index({ index: 500 }) }
        }
      ], { ownViewport: true })
      document.querySelector(".viewport")!.setAttribute(
        "style",
        "overflow-y:auto"
      )
      yield* tick
      scrollTo(1000)
      yield* tick
      assert.deepStrictEqual(indices(), span(47, 57))
      yield* next
      assert.strictEqual(scrollTop(), 500 * itemSize)
    }))

  it.effect("scrolls to a request once its items load, after the parent drops it", () =>
    Effect.gen(function*() {
      const { next, scrollTop } = yield* Steps([
        {
          count: 0,
          scrollTo: {
            target: VirtualListScrollTarget.Index({ index: 500 }),
            align: "end"
          }
        },
        {}
      ])
      yield* next
      assert.strictEqual(scrollTop(), 501 * itemSize - 100)
    }))

  it.effect("scrolls to a newer request that replaced the first while the list was empty", () =>
    Effect.gen(function*() {
      const { next, scrollTop } = yield* Steps([
        {
          count: 0,
          scrollTo: { target: VirtualListScrollTarget.Index({ index: 500 }) }
        },
        {
          count: 0,
          scrollTo: { target: VirtualListScrollTarget.Index({ index: 100 }) }
        },
        {}
      ])
      yield* next
      yield* next
      assert.strictEqual(scrollTop(), 100 * itemSize)
    }))

  it.effect("keeps waiting for a key when shrinking the list clamps the scroll position", () =>
    Effect.gen(function*() {
      const { next, relayout, scrollTop } = yield* Steps([
        { scrollTo: { target: VirtualListScrollTarget.End() } },
        { scrollTo: toKey("wanted") },
        { count: 500 },
        { count: 500, keys: keysWith(500, 100, "wanted") }
      ])
      assert.strictEqual(scrollTop(), 1000 * itemSize - 100)
      yield* next
      yield* next
      assert.strictEqual(scrollTop(), 500 * itemSize - 100)
      relayout()
      yield* tick
      yield* next
      assert.strictEqual(scrollTop(), 100 * itemSize)
    }))

  it.effect("drops a waiting key when the user scrolls 1px up from a clamped position", () =>
    Effect.gen(function*() {
      const { next, relayout, scrollTo, scrollTop } = yield* Steps([
        { scrollTo: { target: VirtualListScrollTarget.End() } },
        { scrollTo: toKey("wanted") },
        { count: 500 },
        { count: 500, keys: keysWith(500, 100, "wanted") }
      ])
      yield* next
      yield* next
      relayout()
      yield* tick
      assert.strictEqual(scrollTop(), 500 * itemSize - 100)
      scrollTo(500 * itemSize - 101)
      yield* tick
      yield* next
      assert.strictEqual(scrollTop(), 500 * itemSize - 101)
    }))

  it.effect("scrolls to a key requested again after another request replaced it", () =>
    Effect.gen(function*() {
      const { next, scrollTop } = yield* Steps([
        {},
        { scrollTo: toKey("wanted") },
        { scrollTo: { target: VirtualListScrollTarget.Index({ index: 200 }) } },
        { scrollTo: toKey("wanted") },
        {},
        { keys: keysWith(1000, 100, "wanted") }
      ])
      yield* next
      yield* next
      assert.strictEqual(scrollTop(), 200 * itemSize)
      yield* next
      yield* next
      yield* next
      assert.strictEqual(scrollTop(), 100 * itemSize)
    }))

  it.effect("ignores a key passed again unchanged, and follows it again with a new id", () =>
    Effect.gen(function*() {
      const keys = keysWith(1000, 100, "wanted")
      const { next, scrollTo, scrollTop } = yield* Steps([
        { keys, scrollTo: toKey("wanted") },
        { keys },
        { keys, scrollTo: toKey("wanted") },
        { keys, scrollTo: toKey("wanted", "again") }
      ])
      assert.strictEqual(scrollTop(), 100 * itemSize)
      scrollTo(6000)
      yield* tick
      yield* next
      yield* next
      assert.strictEqual(scrollTop(), 6000)
      yield* next
      assert.strictEqual(scrollTop(), 100 * itemSize)
    }))

  it.effect("keeps the item in view in place when keyed items are added before it", () =>
    Effect.gen(function*() {
      const keys = Array.from({ length: 1000 }, (_, i) => "k" + i)
      const added = (
        count: number
      ) => [...Array.from({ length: count }, (_, i) => "n" + i), ...keys]
      yield* Effect.scoped(
        Effect.gen(function*() {
          const { next, scrollTo, scrollTop } = yield* Steps([
            { keys, scrollTo: toKey("k100") },
            { count: 1010, keys: added(10), scrollTo: toKey("k100") },
            { count: 1020, keys: added(20), scrollTo: toKey("k100") }
          ])
          assert.strictEqual(scrollTop(), 100 * itemSize)
          yield* next
          assert.strictEqual(scrollTop(), 110 * itemSize)

          scrollTo(4000)
          yield* tick
          yield* next
          assert.strictEqual(scrollTop(), 4200)
        })
      )

      const withHeader = yield* Steps([
        { keys },
        { keys: added(10) }
      ], { listTop: 40 })
      yield* withHeader.next
      assert.strictEqual(withHeader.scrollTop(), 10 * itemSize)
    }))

  it.effect("preserves page position above the list and anchors by key within it", () =>
    Effect.gen(function*() {
      const keys = Array.from({ length: 200 }, (_, i) => "k" + i)
      const reversed = [...keys].reverse()
      const prepended = [
        ...Array.from({ length: 50 }, (_, i) => "n" + i),
        ...reversed
      ]
      const { indices, next, scrollTo, scrollTop } = yield* Steps([
        { keys },
        { keys: reversed },
        { keys: prepended },
        { keys: [...prepended].reverse() }
      ], { page: true, listTop: 2 })
      yield* next
      assert.strictEqual(scrollTop(), 0)
      assert.strictEqual(indices()[0], 0)

      scrollTo(2)
      yield* tick
      yield* next
      assert.strictEqual(scrollTop(), 2 + 50 * itemSize)

      scrollTo(2)
      yield* tick
      scrollTo(0)
      yield* tick
      yield* next
      assert.strictEqual(scrollTop(), 0)
      assert.strictEqual(indices()[0], 0)
    }))

  it.effect("reports a list that grows without a scroll once with trackScroll, and not without it", () =>
    Effect.gen(function*() {
      const tracked = yield* Steps([{ trackScroll: true }, {
        trackScroll: true,
        count: 1001
      }])
      tracked.events.length = 0
      yield* tracked.next
      assert.deepStrictEqual(tracked.events.map((event) => event.length), [
        1001 * itemSize
      ])

      const quiet = yield* Steps([{}, { count: 1001 }])
      quiet.events.length = 0
      yield* quiet.next
      assert.deepStrictEqual(quiet.events, [])
    }))

  it.effect("follows the end as the list grows until the user scrolls away from it", () =>
    Effect.gen(function*() {
      const { next, scrollTo, scrollTop } = yield* Steps([
        { followEnd: true },
        { followEnd: true, count: 1010 },
        { followEnd: true, count: 1020 }
      ])
      scrollTo(1000 * itemSize - 100)
      yield* tick
      yield* next
      assert.strictEqual(scrollTop(), 1010 * itemSize - 100)

      scrollTo(4000)
      yield* tick
      yield* next
      assert.strictEqual(scrollTop(), 4000)
    }))

  it.effect("uses the viewport scroll limit for atEnd, footer growth, followEnd and End()", () =>
    Effect.gen(function*() {
      const { notify } = yield* elementResizeObservers
      const limit = (trailing: number) => 1000 * itemSize + trailing - 100
      const { events, next, scrollTo, scrollTop, setTrailing } = yield* Steps([
        {},
        { followEnd: true },
        { scrollTo: { target: VirtualListScrollTarget.End() } }
      ], { trailing: 48, footer: true })
      const atEnd = () => events.at(-1)?.atEnd
      const growFooter = (trailing: number) => {
        setTrailing(trailing)
        notify(document.querySelector(".footer")!)
      }

      // Last row flush with the bottom, trailing footer out of view.
      scrollTo(limit(48) - 48)
      yield* tick
      assert.strictEqual(atEnd(), false)

      scrollTo(limit(48))
      yield* tick
      assert.strictEqual(atEnd(), true)
      growFooter(108)
      yield* tick
      assert.strictEqual(scrollTop(), limit(48))
      assert.strictEqual(atEnd(), false)

      yield* next
      scrollTo(limit(108))
      yield* tick
      growFooter(168)
      yield* tick
      assert.strictEqual(scrollTop(), limit(168))
      assert.strictEqual(atEnd(), true)

      scrollTo(0)
      yield* tick
      yield* next
      assert.strictEqual(scrollTop(), limit(168))
      assert.strictEqual(atEnd(), true)
    }))

  it.effect("follows the end of a list that starts shorter than a viewport with space after it", () =>
    Effect.gen(function*() {
      const props = { contentAlignment: "end", followEnd: true } as const
      const { next, scrollTo, scrollTop } = yield* Steps([
        { ...props, count: 3 },
        { ...props, count: 4 },
        { ...props, count: 9 }
      ], { trailing: 48 })
      // The fill keeps the list as tall as the viewport until it overflows.
      scrollTo(48)
      yield* tick
      yield* next
      yield* next
      assert.strictEqual(scrollTop(), 9 * itemSize + 48 - 100)
    }))

  it.effect("leaves the page scrolled past the end of a list that follows its end as it grows", () =>
    Effect.gen(function*() {
      const props = { followEnd: true } as const
      const { next, scrollTo, scrollTop } = yield* Steps([
        props,
        { ...props, count: 1001 }
      ], { page: true, trailing: 500 })
      const bottom = 1000 * itemSize + 500 - window.innerHeight
      scrollTo(bottom)
      yield* tick
      yield* next
      assert.strictEqual(scrollTop(), bottom)
    }))

  it.effect("glides to the end of a list that keeps growing with a smooth followEnd until anything else moves it", () =>
    Effect.gen(function*() {
      const followEnd = { behavior: "smooth" } as const
      const end = (count: number) => count * itemSize - 100
      const viewport = () => document.querySelector<HTMLElement>(".viewport")!
      const { next, scrollTo, scrollTop } = yield* Steps([
        { followEnd },
        { followEnd, count: 1002 },
        { followEnd, count: 1004 },
        { followEnd, count: 1006 },
        { followEnd, count: 1008 },
        { followEnd, count: 1010 },
        { followEnd, count: 1012 },
        { followEnd, count: 1014 },
        { followEnd, count: 1016 },
        {
          followEnd,
          count: 1016,
          scrollTo: { target: VirtualListScrollTarget.Offset({ offset: 4000 }) }
        },
        { followEnd, count: 1018 },
        { count: 1018 }
      ])
      const { settle } = yield* frames
      scrollTo(end(1000))
      yield* tick

      yield* next
      assert.isBelow(scrollTop(), end(1002))
      yield* next
      assert.isBelow(scrollTop(), end(1004))
      yield* settle
      assert.strictEqual(scrollTop(), end(1004))

      // A script scroll in an earlier frame callback, before its scroll event.
      window.requestAnimationFrame(() => viewport().scrollTo({ top: 4000 }))
      yield* next
      yield* settle
      assert.strictEqual(scrollTop(), 4000)

      // A scroll mid-glide that a layout sync sees before its scroll event.
      scrollTo(end(1006))
      yield* tick
      yield* next
      document.querySelector(".list")!.append(document.createComment(""))
      viewport().scrollTo({ top: 4000 })
      yield* tick
      yield* next
      yield* settle
      assert.strictEqual(scrollTop(), 4000)

      // A wheel stops the glide where it is, and the next growth doesn't follow.
      scrollTo(end(1010))
      yield* tick
      yield* next
      const wheeled = scrollTop()
      viewport().dispatchEvent(new Event("wheel"))
      yield* next
      assert.strictEqual(scrollTop(), wheeled)

      // Back at the end it follows again, until a request or the props take over.
      scrollTo(end(1014))
      yield* tick
      yield* next
      yield* next
      yield* settle
      assert.strictEqual(scrollTop(), 4000)
      scrollTo(end(1016))
      yield* tick
      yield* next
      const unfollowed = scrollTop()
      yield* next
      yield* settle
      assert.isBelow(unfollowed, end(1018))
      assert.strictEqual(scrollTop(), unfollowed)
    }))

  it.effect("keeps a scroll that a layout sync sees before its scroll event, and a request made after it", () =>
    Effect.gen(function*() {
      const send = { target: VirtualListScrollTarget.End(), id: "send" }
      const again = { target: VirtualListScrollTarget.End(), id: "again" }
      const end = (count: number) => count * itemSize - 100
      const viewport = () => document.querySelector<HTMLElement>(".viewport")!
      const { next, scrollTop } = yield* Steps([
        { scrollTo: send },
        { scrollTo: send, count: 1002 },
        { scrollTo: again, count: 1002 },
        { scrollTo: again, count: 1004 }
      ])
      viewport().scrollTo({ top: 4000 })
      document.querySelector(".list")!.append(document.createComment(""))
      yield* next
      assert.strictEqual(scrollTop(), 4000)

      // The new request must survive the pending scroll event.
      viewport().scrollTo({ top: end(1002) })
      yield* next
      yield* next
      assert.strictEqual(scrollTop(), end(1004))
    }))

  it.effect("applies a request made while the viewport is hidden once it shows, and holds it through another hide and growth", () =>
    Effect.gen(function*() {
      const scrollTo = { target: VirtualListScrollTarget.End() }
      const { hide, next, scrollTop } = yield* Steps([
        {},
        { scrollTo },
        { scrollTo, count: 1002 }
      ])
      const end = (count: number) => count * itemSize - 100
      const sync = Effect.gen(function*() {
        document.querySelector(".list")!.append(document.createComment(""))
        yield* tick
      })
      // Hide before the scroll event fires.
      document.querySelector<HTMLElement>(".viewport")!.scrollTo({ top: 4000 })
      hide(true)
      yield* next
      hide(false)
      yield* sync
      assert.strictEqual(scrollTop(), end(1000))

      hide(true)
      yield* sync
      hide(false)
      yield* next
      assert.strictEqual(scrollTop(), end(1002))
    }))

  it.effect("holds a request at a fractional end through a clamping shrink, until a scroll of 0.5px", () =>
    Effect.gen(function*() {
      const scrollTo = { target: VirtualListScrollTarget.End() }
      // The end is 0.5px short of the whole-pixel scroll range.
      const listTop = 0.5
      const { next, relayout, scrollTop } = yield* Steps([
        { scrollTo },
        { scrollTo, count: 990 },
        { scrollTo, count: 995 },
        { scrollTo, count: 990 },
        { scrollTo, count: 995 }
      ], { listTop })
      const end = (count: number) => listTop + count * itemSize - 100
      const list = document.querySelector(".list")!

      // Deliver the scroll event caused by clamping.
      yield* next
      relayout()
      yield* tick
      yield* next
      assert.strictEqual(scrollTop(), end(995))

      // Scroll after sync records the clamp, before either scroll event.
      yield* next
      document.querySelector<HTMLElement>(".viewport")!.scrollTo({
        top: end(990) - 0.5
      })
      list.append(document.createComment(""))
      yield* next
      assert.strictEqual(scrollTop(), end(990) - 0.5)
    }))

  it.effect("jumps to the end when placed, after a dataset change, with reduced motion and on a plain request, and glides on a smooth one", () =>
    Effect.gen(function*() {
      const followEnd = { behavior: "smooth" } as const
      const smooth: VirtualListScrollTo = {
        target: VirtualListScrollTarget.End(),
        behavior: "smooth"
      }
      const dataset = "other"
      const end = (count: number) => count * itemSize - 100
      const reduced = { matches: false }
      const { matchMedia } = window
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          window.matchMedia = () => reduced as MediaQueryList
        }),
        () => Effect.sync(() => (window.matchMedia = matchMedia))
      )
      const { settle } = yield* frames
      const { next, scrollTo, scrollTop } = yield* Steps([
        // Render rows above the end so an unintended glide is observable.
        { followEnd, scrollTo: smooth, overscan: 10 },
        { followEnd, scrollTo: smooth, count: 1004, dataset },
        { followEnd, scrollTo: smooth, count: 1008, dataset },
        {
          followEnd,
          scrollTo: { target: VirtualListScrollTarget.End(), id: "plain" },
          count: 1008,
          dataset
        },
        { scrollTo: { ...smooth, id: "send" }, count: 1008, dataset }
      ])
      assert.strictEqual(scrollTop(), end(1000))
      yield* next
      assert.strictEqual(scrollTop(), end(1004))

      reduced.matches = true
      yield* next
      assert.strictEqual(scrollTop(), end(1008))

      reduced.matches = false
      scrollTo(0)
      yield* tick
      yield* next
      assert.strictEqual(scrollTop(), end(1008))

      scrollTo(0)
      yield* tick
      yield* next
      assert.isAbove(scrollTop(), 0)
      assert.isBelow(scrollTop(), end(1008))
      yield* settle
      assert.strictEqual(scrollTop(), end(1008))
    }))
})
