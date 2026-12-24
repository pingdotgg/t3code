// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { BrowserHost, Html, HtmlServer } from "effect/ui/html"
import { VirtualGrid, type VirtualGridEvents, type VirtualGridProps, VirtualListScrollTarget } from "effect/ui/kit"
import { click, container, tick } from "./utils/document.ts"

const rowSize = 20
const columnSize = 50
const headerSize = 40
const base: VirtualGridProps = {
  rows: { count: 1000, size: rowSize, overscan: 1, firstPosition: 2 },
  columns: { count: 100, size: columnSize, overscan: 1 }
}

const Advanced = UiSchema.TaggedEnum({ Advanced: {} })

/** Renders `steps[step]`, and keys the cells by step, so `.next` replaces them. */
const Page = (
  steps: ReadonlyArray<VirtualGridProps>,
  events: Array<VirtualGridEvents> = []
) =>
  Html.component({
    name: "Page",
    model: Schema.Struct({ step: Schema.Number }),
    message: Advanced
  }).make({
    init: () => ({ step: 0 }),
    update: { Advanced: ($) => ({ step: $.model.step + 1 }) },
    view: (h, model) =>
      h.div.children(
        h.button.class("next").on("click", Advanced.Advanced()).children(
          "Next"
        ),
        VirtualGrid(h, {
          props: steps[model.step]!,
          onEmit: (event) => {
            events.push(event)
            return undefined
          },
          view: (grid) =>
            grid.viewport(h.div.class("viewport")).children(
              grid.grid(h.div.class("grid")).children(
                h.div.class("header").attr("role", "row").children(
                  grid.columns.map((column) =>
                    grid.cell({
                      element: h.div.class("heading").key(String(column)).attr(
                        "role",
                        "columnheader"
                      ),
                      index: column
                    }).children(h.button.children("Column " + column))
                  )
                ),
                grid.body(h.div.class("body")).children(
                  grid.rows.map((row) =>
                    grid.row({
                      element: h.div.class("row").key(String(row)),
                      index: row
                    }).children(
                      grid.columns.map((column) =>
                        grid.cell({
                          element: h.div.class("cell").key(
                            model.step + ":" + column
                          ),
                          index: column
                        }).children(h.button.children(row + ":" + column))
                      )
                    )
                  )
                )
              )
            )
        })
      )
  })

/**
 * Lays out the grid as a browser would: a 200 × 100 viewport over a
 * `headerSize` header and the rows below it, with columns from the inline
 * start, the right edge in RTL, where `scrollLeft` runs negative.
 */
const layout = (rtl: boolean) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const original = Element.prototype.getBoundingClientRect
      const width = 200
      const height = 100
      const rowsLength = 1000 * rowSize
      const columnsLength = 100 * columnSize
      let top = 0
      let left = 0
      const clamp = () => {
        top = Math.max(0, Math.min(top, headerSize + rowsLength - height))
        left = Math.max(0, Math.min(left, columnsLength - width))
      }
      const gridLeft = () => rtl ? width + left - columnsLength : -left
      const index = (element: Element) => Number(element.getAttribute("data-index"))
      Element.prototype.getBoundingClientRect = function(this: Element) {
        const box = (x: number, y: number, w: number, h: number) => DOMRect.fromRect({ x, y, width: w, height: h })
        const list = this.classList
        if (list.contains("viewport")) return box(0, 0, width, height)
        if (list.contains("grid")) {
          return box(gridLeft(), -top, columnsLength, headerSize + rowsLength)
        }
        if (list.contains("header")) {
          return box(gridLeft(), -top, columnsLength, headerSize)
        }
        if (list.contains("body")) {
          return box(gridLeft(), headerSize - top, columnsLength, rowsLength)
        }
        if (list.contains("row")) {
          return box(
            gridLeft(),
            headerSize - top + index(this) * rowSize,
            columnsLength,
            rowSize
          )
        }
        if (list.contains("cell") || list.contains("heading")) {
          const row = this.parentElement!.getBoundingClientRect()
          const column = index(this)
          return box(
            rtl
              ? gridLeft() + columnsLength - (column + 1) * columnSize
              : gridLeft() + column * columnSize,
            row.y,
            columnSize,
            row.height
          )
        }
        return original.call(this)
      }
      const viewport = () => document.querySelector<HTMLElement>(".viewport")!
      const relayout = () => viewport().dispatchEvent(new Event("scroll"))
      const install = () => {
        const element = viewport()
        const define = (key: string, descriptor: PropertyDescriptor) =>
          Object.defineProperty(element, key, {
            configurable: true,
            ...descriptor
          })
        define("clientWidth", { value: width })
        define("clientHeight", { value: height })
        define("scrollWidth", { value: columnsLength })
        define("scrollHeight", { value: headerSize + rowsLength })
        define("scrollTop", {
          get: () => top,
          set: (value: number) => {
            top = value
            clamp()
          }
        })
        define("scrollLeft", {
          get: () => rtl ? -left : left,
          set: (value: number) => {
            left = rtl ? -value : value
            clamp()
          }
        })
        element.scrollTo = ((options: ScrollToOptions) => {
          if (options.top !== undefined) element.scrollTop = options.top
          if (options.left !== undefined) element.scrollLeft = options.left
          setTimeout(relayout, 0)
        }) as typeof element.scrollTo
      }
      /** Scrolls both axes in one event, `left` from the inline start. */
      const scrollTo = (nextTop: number, nextLeft: number) => {
        top = nextTop
        left = nextLeft
        clamp()
        relayout()
      }
      return { install, scrollTo, original }
    }),
    ({ original }) =>
      Effect.sync(() => {
        Element.prototype.getBoundingClientRect = original
      })
  )

const mount = Effect.fnUntraced(function*(
  steps: ReadonlyArray<VirtualGridProps>,
  { rtl = false }: { readonly rtl?: boolean } = {}
) {
  const geometry = yield* layout(rtl)
  const events: Array<VirtualGridEvents> = []
  const app = yield* container
  if (rtl) {
    app.setAttribute("dir", "rtl")
    app.style.direction = "rtl"
  }
  yield* BrowserHost.mountEffect(Page(steps, events), {}, app)
  geometry.install()
  yield* tick
  yield* tick
  const next = Effect.gen(function*() {
    click(app.querySelector(".next")!)
    yield* tick
    yield* tick
  })
  return { ...geometry, app, events, next }
})

const indices = (elements: Iterable<Element>) =>
  Array.from(elements, (element) => Number(element.getAttribute("data-index")))
const rows = (app: Element) => indices(app.querySelectorAll(".row"))
const columns = (app: Element, row: number) => indices(app.querySelectorAll(`.row[data-index="${row}"] .cell`))
const at = (app: Element, selector: string) => app.querySelector<HTMLElement>(selector)!
const span = (start: number, end: number) => Array.from({ length: end - start + 1 }, (_, i) => start + i)
const lastOf = (events: ReadonlyArray<VirtualGridEvents>, tag: string) => {
  const event = [...events].reverse().find((event) => event._tag === tag) as
    | { readonly first: number; readonly last: number }
    | undefined
  return event && { first: event.first, last: event.last }
}

describe("VirtualGrid", { concurrent: false }, () => {
  it.effect("renders the first rows and columns as a table with positions in the whole grid", () =>
    Effect.gen(function*() {
      const { html } = yield* HtmlServer.renderToHtml(
        Page([{
          rows: { ...base.rows, initialCount: 3 },
          columns: { ...base.columns, initialCount: 4 }
        }]),
        {}
      )
      const app = document.createElement("div")
      app.innerHTML = html
      const style = (selector: string, property: string) => at(app, selector).style.getPropertyValue(property)
      const attrs = (selector: string, name: string) =>
        Array.from(
          app.querySelectorAll(selector),
          (element) => element.getAttribute(name)
        )

      assert.strictEqual(at(app, ".grid").getAttribute("role"), "table")
      assert.strictEqual(at(app, ".grid").getAttribute("aria-rowcount"), "1001")
      assert.strictEqual(at(app, ".grid").getAttribute("aria-colcount"), "100")
      assert.strictEqual(style(".grid", "inline-size"), "5000px")
      assert.strictEqual(at(app, ".body").getAttribute("role"), "rowgroup")
      assert.strictEqual(style(".body", "padding-block-end"), "19940px")

      assert.deepStrictEqual(rows(app), span(0, 2))
      assert.deepStrictEqual(attrs(".row", "role"), ["row", "row", "row"])
      assert.deepStrictEqual(attrs(".row", "aria-rowindex"), ["2", "3", "4"])
      assert.strictEqual(style(".row", "display"), "flex")
      assert.strictEqual(style(".row", "block-size"), "20px")

      assert.deepStrictEqual(columns(app, 0), span(0, 3))
      const firstRow = ".row[data-index=\"0\"] .cell"
      assert.deepStrictEqual(attrs(firstRow, "role"), [
        "cell",
        "cell",
        "cell",
        "cell"
      ])
      assert.deepStrictEqual(attrs(firstRow, "aria-colindex"), [
        "1",
        "2",
        "3",
        "4"
      ])
      assert.strictEqual(style(".cell", "inline-size"), "50px")
      assert.deepStrictEqual(attrs(".heading", "role"), [
        "columnheader",
        "columnheader",
        "columnheader",
        "columnheader"
      ])
    }))

  for (const rtl of [false, true]) {
    it.effect(`windows the rows below the header and the columns from the inline start${rtl ? " in RTL" : ""}`, () =>
      Effect.gen(function*() {
        const { app, events, scrollTo } = yield* mount([base], { rtl })
        scrollTo(2000, 1000)
        yield* tick
        // The body starts `headerSize` below the top of the scrolled content.
        assert.deepStrictEqual(lastOf(events, "ScrolledRows"), {
          first: 98,
          last: 102
        })
        assert.deepStrictEqual(lastOf(events, "ScrolledColumns"), {
          first: 20,
          last: 23
        })
        assert.deepStrictEqual(rows(app), span(97, 103))
        assert.deepStrictEqual(columns(app, 97), span(19, 24))
        assert.strictEqual(at(app, ".body").style.paddingBlockStart, "1940px")
        assert.strictEqual(
          at(app, ".row[data-index=\"97\"] .cell").style.marginInlineStart,
          "950px"
        )
      }).pipe(Effect.scoped))
  }

  it.effect("keeps the focused cell and its neighbours rendered while both axes scroll away", () =>
    Effect.gen(function*() {
      const { app, next, scrollTo } = yield* mount([base, base, {
        ...base,
        rows: { ...base.rows, count: 0 }
      }])
      const button = at(
        app,
        ".row[data-index=\"3\"] .cell[data-index=\"2\"] button"
      )
      button.focus()
      yield* tick

      scrollTo(2000, 1000)
      yield* tick
      assert.strictEqual(document.activeElement, button)
      assert.deepStrictEqual(rows(app), [2, 3, 4, ...span(97, 103)])
      assert.deepStrictEqual(columns(app, 97), [1, 2, 3, ...span(19, 24)])
      assert.strictEqual(
        at(app, ".row[data-index=\"97\"]").style.marginBlockStart,
        "1840px"
      )
      assert.strictEqual(
        at(app, ".row[data-index=\"97\"] .cell[data-index=\"19\"]").style
          .marginInlineStart,
        "750px"
      )

      // A new key at the same row and column takes the focus over.
      yield* next
      const replaced = at(
        app,
        ".row[data-index=\"3\"] .cell[data-index=\"2\"] button"
      )
      assert.notStrictEqual(replaced, button)
      assert.strictEqual(document.activeElement, replaced)

      replaced.blur()
      yield* tick
      assert.deepStrictEqual(rows(app), span(97, 103))
      assert.deepStrictEqual(columns(app, 97), span(19, 24))

      // With no body row left, the focus goes to the viewport, not a header.
      at(app, ".row[data-index=\"98\"] .cell[data-index=\"20\"] button").focus()
      yield* tick
      yield* next
      assert.strictEqual(document.activeElement, at(app, ".viewport"))
    }).pipe(Effect.scoped))

  it.effect("keeps the scroll offset when the row size changes", () =>
    Effect.gen(function*() {
      const { app, next, scrollTo } = yield* mount([base, {
        ...base,
        rows: { ...base.rows, size: 2 * rowSize }
      }])
      scrollTo(headerSize + 2000, 0)
      yield* tick
      assert.deepStrictEqual(rows(app), span(99, 105))
      yield* next
      assert.deepStrictEqual(rows(app), span(49, 53))
    }).pipe(Effect.scoped))

  it.effect("centres each axis on its requested index, past the header and from the right in RTL", () =>
    Effect.gen(function*() {
      const center = (index: number) => ({
        target: VirtualListScrollTarget.Index({ index }),
        align: "center" as const
      })
      const columnsOnly: VirtualGridProps = {
        rows: { ...base.rows, count: 0, scrollTo: center(500) },
        columns: { ...base.columns, scrollTo: center(40) }
      }
      // The rows load after the column jump, and their request still waits.
      const { app, next } = yield* mount([columnsOnly, {
        ...columnsOnly,
        rows: { ...columnsOnly.rows, count: base.rows.count }
      }], { rtl: true })
      const viewport = at(app, ".viewport")
      assert.strictEqual(viewport.scrollLeft, -1925)
      yield* next
      assert.strictEqual(viewport.scrollTop, 10000)
    }).pipe(Effect.scoped))
})
