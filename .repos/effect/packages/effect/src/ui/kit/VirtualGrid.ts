/**
 * A grid that renders only the rows and columns near the visible part of its
 * scroll container, and leaves room for the others so both scrollbars cover
 * the whole grid.
 *
 * `VirtualGrid` is a headless component: it keeps a window of rows and a
 * window of columns, each worked out by `Virtualizer` on its own axis, and
 * a mount on `grid` follows scrolling, resizing and focus. Your view draws
 * the scroll container, the grid, any header, the body, and a `row` for each
 * index in `rows` with a `cell` for each index in `columns`.
 *
 * **Anatomy**
 *
 * | Part | Element |
 * | :-- | :-- |
 * | `viewport` | `<div>`: the element that scrolls, around `grid` |
 * | `grid` | `<div>`, `role="table"` unless another role is set: `aria-rowcount`, `aria-colcount` and the full width |
 * | `body` | `<div>`, `role="rowgroup"` unless another role is set: the rows, after any header in `grid` |
 * | `row` | `<div>`, `role="row"` unless another role is set |
 * | `cell` | `<div>`, `role="cell"` unless another role is set |
 *
 * `row` and `cell` take `{ element, index }`. Draw a `row` for each index
 * in `rows`, in order, as children of `body`, and in each a `cell` for each
 * index in `columns`, in order, keying each element by its index or the
 * item's own id. A header row goes in `grid` before `body`: draw its cells
 * with `cell` too, in a row of your own with `display: flex`, and they line
 * up with the columns below, as a `role="columnheader"` set on them stays.
 *
 * **Data attributes**
 *
 * - `row` and `cell`: `data-index`, the index of the row or the column.
 *
 * **Keyboard**
 *
 * Rows and cells say where they are in the whole grid with `aria-rowindex`
 * and `aria-colindex`, and `grid` says how big it is with `aria-rowcount`
 * and `aria-colcount`. They count from each axis's `firstPosition` out of
 * its `setSize`, so a header row takes `firstPosition: 2` on `rows`. The
 * cell that has the focus, or holds the element that has it, stays rendered
 * with the cells around it wherever either axis scrolls, so Tab and Shift+Tab
 * reach its neighbours in its row, but not columns that aren't rendered.
 * Removing the focused cell moves focus to the cell now at its row and column,
 * clamped to the grid, then to `viewport`, which sets `tabindex="0"` while
 * its content overflows and `tabindex="-1"` otherwise. Arrow keys move
 * nothing, which is why the roles are `table`, not `grid`.
 *
 * **Layout**
 *
 * Sizes are exact: a row is `size` tall and a column `size` wide, or
 * `sizes[index]` when `sizes` is given, and nothing is measured. Rows are in
 * the flow of `body` and cells in the flow of each flex row, so
 * `position: sticky` works on a header. Rows are windowed from the top of
 * `body`, so a header above it is accounted for. Columns run from the right
 * edge in a right-to-left `direction`.
 *
 * **Scrolling**
 *
 * `scrollTo` on each axis scrolls to an index, an offset or the end, from
 * the start of `body` on that axis. A request waits while the axis has no
 * items, until it's applied, a newer one replaces it, or the user scrolls.
 * After each scroll the grid also renders ahead in the direction it moved,
 * as `VirtualList` does.
 *
 * **Styling**
 *
 * `grid` writes `inline-size`, the width of all columns. `body` writes
 * `padding-block-start` and `padding-block-end` for the rows left out, and
 * the first row of a range kept apart from the others `margin-block-start`.
 * A row writes `display: flex` and `block-size`, a cell `inline-size`, both
 * with `box-sizing: border-box`, and the first cell of each range
 * `margin-inline-start` for the columns left out before it. A `viewport`
 * needs a bounded size and an `overflow` that scrolls.
 *
 * **Limits**
 *
 * - `grid` carries the component's mount, so it can't take a mount of your
 *   own.
 * - The grid scrolls with its `viewport` only.
 * - A sticky header covers the top rows of the window, which still renders
 *   them.
 * - On the server, and on a host that doesn't run mounts, the first
 *   `initialCount` rows and columns are rendered, or those around a
 *   `scrollTo` target.
 *
 * **Example** (A grid of ten thousand rows by two hundred columns)
 *
 * ```ts import.meta.vitest
 * import { Html, HtmlServer } from "effect/ui/html"
 * import { VirtualGrid } from "effect/ui/kit"
 * import { Effect, Schema } from "effect"
 *
 * const Sheet = Html.component({
 *   name: "Sheet",
 *   model: Schema.Struct({}),
 *   message: Schema.Never
 * }).make({
 *   init: () => ({}),
 *   update: ($) => $.model,
 *   view: (h) =>
 *     VirtualGrid(h, {
 *       props: {
 *         rows: { count: 10_000, size: 32, initialCount: 20 },
 *         columns: { count: 200, size: 120, initialCount: 8 }
 *       },
 *       view: (grid) =>
 *         grid.viewport(h.div.class("scroller")).children(
 *           grid.grid(h.div).children(
 *             grid.body(h.div).children(
 *               grid.rows.map((row) =>
 *                 grid.row({ element: h.div.key(String(row)), index: row }).children(
 *                   grid.columns.map((column) =>
 *                     grid.cell({ element: h.div.key(String(column)), index: column })
 *                       .children(row + ":" + column)
 *                   )
 *                 )
 *               )
 *             )
 *           )
 *         )
 *     })
 * })
 *
 * const { html } = await Effect.runPromise(HtmlServer.renderToHtml(Sheet, {}))
 * if (!html.includes("19:7") || html.includes("20:0") || !html.includes('aria-colcount="200"')) {
 *   throw new Error("expected the first 20 rows and 8 columns of 10000 by 200")
 * }
 * ```
 *
 * @stability unstable
 * @since 4.2.0
 */

import * as Effect from "../../Effect.ts"
import * as Queue from "../../Queue.ts"
import * as Schema from "../../Schema.ts"
import * as Stream from "../../Stream.ts"
import * as Html from "../html/Html.ts"
import * as Mount from "../Mount.ts"
import * as UiSchema from "../UiSchema.ts"
import * as View from "../View.ts"
import * as Virtualizer from "../Virtualizer.ts"
import { attrSelector, defaults, ownStyle } from "./internal/attributes.ts"
import { activeOf, focusableSelector } from "./internal/dom.ts"

const viewportAttr = "data-virtual-grid-viewport"
const bodyAttr = "data-virtual-grid-body"
const rowAttr = "data-virtual-grid-row"
const cellAttr = "data-virtual-grid-cell"
const scrollEndDelay = 100

/**
 * Schema for {@link VirtualGridAxis}.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export const VirtualGridAxis = Schema.Struct({
  /** How many rows or columns the grid has. 0 when omitted. */
  count: Schema.optional(Schema.Number),
  /** The height of a row or the width of a column, in pixels. */
  size: Schema.Number,
  /** The size of each row or column by index, in place of `size`. */
  sizes: Schema.optional(Schema.Array(Schema.Number)),
  /**
   * How many to render on each side of the visible ones, 3 when omitted.
   * After a scroll, the grid also renders as far ahead as that scroll moved,
   * up to the viewport's size.
   */
  overscan: Schema.optional(Schema.Number),
  /**
   * How many to render before the viewport is known, and on the server. One
   * and the overscan when omitted.
   */
  initialCount: Schema.optional(Schema.Number),
  /**
   * Scrolls this axis to a target, and again for each request that differs
   * from the last. A `Key` target finds nothing, since the grid has no keys.
   */
  scrollTo: Schema.optional(Virtualizer.ScrollTo),
  /**
   * How many rows or columns the whole set has when the grid holds only some
   * of them, for `aria-rowcount` or `aria-colcount`, or -1 when that isn't
   * known. `count` and the positions before `firstPosition` when omitted.
   */
  setSize: Schema.optional(Schema.Number),
  /**
   * The position of the first row or column in the whole set, from 1, for
   * `aria-rowindex` or `aria-colindex`. 1 when omitted.
   */
  firstPosition: Schema.optional(Schema.Number)
})

/**
 * The props of one axis of a {@link VirtualGrid}: its rows or its columns.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type VirtualGridAxis = typeof VirtualGridAxis.Type

/**
 * Schema for {@link VirtualGridProps}.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export const VirtualGridProps = Schema.Struct({
  rows: VirtualGridAxis,
  columns: VirtualGridAxis
})

/**
 * The props of a {@link VirtualGrid}, one {@link VirtualGridAxis} for its rows
 * and one for its columns.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type VirtualGridProps = typeof VirtualGridProps.Type

const { _tag: _, ...scrolled } = Virtualizer.Events.cases.Scrolled.fields

/**
 * The events of a {@link VirtualGrid}.
 *
 * **Details**
 *
 * `ScrolledRows` and `ScrolledColumns` carry `VirtualList`'s `Scrolled`
 * fields for their axis, with offsets from the start of `body` and `height`
 * the viewport's size along the axis. Each is emitted when its `first`,
 * `last`, `atStart`, `atEnd` or `scrolling` changes.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export const VirtualGridEvents = UiSchema.TaggedEnum({
  ScrolledRows: scrolled,
  ScrolledColumns: scrolled
})

/**
 * The events of a {@link VirtualGrid}.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type VirtualGridEvents = typeof VirtualGridEvents.Type

const Model = Schema.Struct({
  rows: Virtualizer.Model,
  columns: Virtualizer.Model
})

type Model = typeof Model.Type

// What the mount reports for each axis, in one message so a diagonal scroll
// renders once.
const Message = UiSchema.TaggedEnum({
  Reported: {
    rows: Schema.Array(Virtualizer.Message),
    columns: Schema.Array(Virtualizer.Message)
  }
})

type Message = typeof Message.Type

const coreOf = (axis: VirtualGridAxis): Virtualizer.Props => ({
  ...axis,
  itemSize: axis.size,
  measure: false
})

const Axis = Schema.Struct({
  first: Virtualizer.Bounds,
  last: Virtualizer.Bounds,
  fresh: Schema.NullOr(Virtualizer.ScrollTo),
  // The span the request brings into view. The mount aligns it.
  request: Schema.NullOr(Schema.Struct({
    scrollTo: Virtualizer.ScrollTo,
    start: Schema.Number,
    end: Schema.Number,
    align: Virtualizer.Align
  })),
  waiting: Schema.Boolean
})

type Axis = typeof Axis.Type

type Messages = ReadonlyArray<Virtualizer.Message>

interface Seen {
  readonly start: number
  // The visible bounds at the report, to detect a layout change.
  readonly bounds?: string
  readonly height: number
  readonly length: number
  readonly atStart: boolean
  readonly atEnd: boolean
}

const TrackVirtualGrid = Mount.makeStream(
  "TrackVirtualGrid",
  { args: { id: Schema.String, rows: Axis, columns: Axis } },
  (grid: HTMLElement, initial, changes) =>
    Stream.callback<Message>((queue) =>
      Effect.gen(function*() {
        let args = initial
        const document = grid.ownerDocument
        const window = document.defaultView!
        const select = (name: string) => attrSelector(name, args.id)
        const viewport = grid.closest<HTMLElement>(select(viewportAttr))
        if (viewport === null) return
        const send = ([rows, columns]: readonly [Messages, Messages]) => {
          if (rows.length + columns.length > 0) {
            Queue.offerUnsafe(queue, Message.Reported({ rows, columns }))
          }
        }
        const both = <A>(f: (axis: Axis, i: 0 | 1) => A): readonly [A, A] => [
          f(args.rows, 0),
          f(args.columns, 1)
        ]
        const boundsOf = ({ first, last }: Axis) => JSON.stringify([first, last])
        const indexOf = (element: Element) => Number(element.getAttribute("data-index"))

        let reported: ReadonlyArray<Seen> | null = null
        let overflowing = false
        let scrolling = false
        let told = false
        let rtl = false
        let endTimer: ReturnType<typeof setTimeout> | undefined
        let focusTimer: ReturnType<typeof setTimeout> | undefined
        let focused: {
          readonly cell: Element
          readonly at: readonly [number | null, number]
        } | null = null
        const applied: Array<Virtualizer.ScrollTo | null> = [null, null]
        // The scroll position the grid last saw or set, so its own scrolls
        // aren't taken for the user's.
        const position = () => [viewport.scrollTop, viewport.scrollLeft]
        let seen = position()
        // Refocuses a cell replaced without new args, such as by a new key,
        // before the focusout timer forgets where it was.
        const mutationObserver = typeof MutationObserver === "undefined"
          ? null
          : new MutationObserver(() => {
            if (focused !== null && !focused.cell.isConnected) refocus()
          })
        const movedByUser = () => {
          const was = seen
          seen = position()
          return seen.some((at, i) => !Virtualizer.same(at, was[i]!))
        }

        // The viewport's offset into the body on each axis, and both sizes.
        const measure = (): readonly [Seen, Seen] | null => {
          const body = grid.querySelector(select(bodyAttr))
          const view = viewport.getBoundingClientRect()
          if (body === null || (view.width === 0 && view.height === 0)) {
            return null
          }
          const rect = body.getBoundingClientRect()
          const top = view.top + viewport.clientTop
          const left = view.left + viewport.clientLeft
          rtl = window.getComputedStyle(grid).direction === "rtl"
          const seen = (start: number, height: number, length: number) => ({
            start,
            height,
            length,
            atStart: start <= Virtualizer.edgeThreshold,
            atEnd: length - start - height <= Virtualizer.edgeThreshold
          })
          return [
            seen(top - rect.top, viewport.clientHeight, rect.height),
            seen(
              rtl
                ? rect.right - left - viewport.clientWidth
                : left - rect.left,
              viewport.clientWidth,
              rect.width
            )
          ]
        }

        const report = (
          now = measure(),
          scrolled: ReadonlyArray<Virtualizer.ScrollTo | null> = [null, null]
        ) => {
          if (now === null) return
          const over = viewport.scrollHeight > viewport.clientHeight ||
            viewport.scrollWidth > viewport.clientWidth
          const was = reported
          if (
            was !== null && over === overflowing && scrolling === told &&
            both((axis, i) => {
              const { first, last } = axis
              const seen = now[i]
              const before = was[i]!
              // An unchanged offset needs no report unless the layout moved.
              return scrolled[i] === null &&
                Virtualizer.same(seen.height, before.height) &&
                seen.atStart === before.atStart &&
                seen.atEnd === before.atEnd &&
                ((Virtualizer.same(seen.start, before.start) &&
                  boundsOf(axis) === before.bounds) ||
                  (Virtualizer.within(first, seen.start) &&
                    Virtualizer.within(last, seen.start + seen.height)))
            }).every(Boolean)
          ) return
          const tell = scrolling !== told
          reported = both((axis, i) => ({ ...now[i], bounds: boundsOf(axis) }))
          overflowing = over
          told = scrolling
          send(both((_, i) => [
            ...(tell
              ? [
                Virtualizer.Message.ScrolledViewport({
                  offset: now[i].start,
                  height: now[i].height,
                  length: now[i].length,
                  scrolling
                })
              ]
              : []),
            Virtualizer.Message.MovedViewport({
              ...now[i],
              overflowing: over,
              anchor: null,
              scrolled: scrolled[i]!
            })
          ]))
        }

        const onScrollEnd = () => {
          clearTimeout(endTimer)
          endTimer = setTimeout(() => {
            scrolling = false
            report()
          }, scrollEndDelay)
        }

        const onScroll = () => {
          if ("onscrollend" in window) clearTimeout(endTimer)
          else onScrollEnd()
          scrolling = true
          // The user's scroll drops a request still waiting for its axis to
          // have items.
          const user = movedByUser()
          send(both(({ request, waiting }) =>
            user && waiting && request === null
              ? [Virtualizer.Message.ScrolledByUser()]
              : []
          ))
          report()
        }

        const take = (element: HTMLElement) => {
          element.focus({ preventScroll: true })
          return activeOf(document) === element
        }

        const onFocus = () => {
          const cell = activeOf(document)?.closest(select(cellAttr)) ?? null
          const row = cell?.closest(select(rowAttr)) ?? null
          const next = cell !== null && grid.contains(cell)
            ? {
              cell,
              at: [row === null ? null : indexOf(row), indexOf(cell)] as const
            }
            : null
          const was = focused
          focused = next
          // Only a focused cell's removal needs watching.
          mutationObserver?.disconnect()
          if (next !== null) {
            mutationObserver?.observe(grid, { childList: true, subtree: true })
          }
          if (next?.at[0] === was?.at[0] && next?.at[1] === was?.at[1]) return
          send(both((_, i) => {
            const index = next?.at[i] ?? null
            return [
              index === null
                ? Virtualizer.Message.BlurredItems()
                : Virtualizer.Message.FocusedItem({ index, key: null })
            ]
          }))
        }

        // Only when the focus hasn't moved elsewhere.
        const refocus = () => {
          if (focused === null) return
          const active = activeOf(document)
          if (
            !focused.cell.isConnected &&
            (active === null || active === document.body ||
              active === document.documentElement)
          ) {
            const [row, column] = focused.at
            const pick = (elements: ReadonlyArray<Element>, index: number) =>
              elements.find((element) => indexOf(element) >= index) ??
                elements.at(-1)
            const all = (name: string) => Array.from(grid.querySelectorAll<HTMLElement>(select(name)))
            // A body cell with no body row left falls back to the viewport.
            const line = row === null ? null : pick(all(rowAttr), row)
            const cell = line === undefined ? undefined : pick(
              all(cellAttr).filter((cell) => cell.closest(select(rowAttr)) === line),
              column
            ) as HTMLElement | undefined
            ;[
              ...(cell === undefined ? [] : [
                cell,
                ...cell.querySelectorAll<HTMLElement>(focusableSelector)
              ]).filter((element) => element.matches(focusableSelector)),
              viewport
            ].some(take)
          }
          onFocus()
        }

        const sync = () => {
          refocus()
          send(both(({ fresh, request }) =>
            fresh !== null &&
              (request === null ||
                !Virtualizer.sameScrollTo(request.scrollTo, fresh))
              ? [Virtualizer.Message.RequestedScroll({ scrollTo: fresh })]
              : []
          ))
          const now = measure()
          if (now === null) return
          const options: ScrollToOptions = { behavior: "instant" }
          const scrolled = both(({ request }, i) => {
            const done = applied[i]
            if (request === null) return applied[i] = null
            if (
              done !== null && Virtualizer.sameScrollTo(done, request.scrollTo)
            ) {
              return null
            }
            const { height, start } = now[i]
            const by = Virtualizer.alignedStart(
              request.start,
              request.end,
              start,
              height,
              request.align
            ) - start
            if (i === 0) options.top = viewport.scrollTop + by
            else options.left = viewport.scrollLeft + (rtl ? -by : by)
            return applied[i] = request.scrollTo
          })
          if (scrolled.some((request) => request !== null)) {
            viewport.scrollTo(options)
            seen = position()
            report(measure(), scrolled)
          } else report(now)
        }

        const own = new AbortController()
        const options = { signal: own.signal, passive: true }
        viewport.addEventListener("scroll", onScroll, options)
        viewport.addEventListener("scrollend", onScrollEnd, options)
        grid.addEventListener("focusin", onFocus, options)
        // The next focused element is only known after focusout.
        grid.addEventListener("focusout", () => {
          clearTimeout(focusTimer)
          focusTimer = setTimeout(onFocus, 0)
        }, options)
        const resizeObserver = typeof ResizeObserver === "undefined"
          ? null
          : new ResizeObserver(() => report())
        resizeObserver?.observe(viewport)
        resizeObserver?.observe(grid)

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            clearTimeout(focusTimer)
            clearTimeout(endTimer)
            resizeObserver?.disconnect()
            mutationObserver?.disconnect()
            own.abort()
          })
        )

        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            args = next
            sync()
          })).pipe(Effect.forkScoped)
      })
    )
)

type PartOf<B extends View.PartTarget<"div">> = ReturnType<B["attr"]>

type Div = Html.Element<
  Message,
  never,
  Html.EventsOf<"div">,
  HTMLDivElement,
  "div"
>

const sizeOf = (axis: VirtualGridAxis, index: number) => axis.sizes?.[index] ?? axis.size

const countOf = (axis: VirtualGridAxis, plan: Virtualizer.Plan) =>
  String(axis.setSize ?? plan.count + (axis.firstPosition ?? 1) - 1)

/**
 * A headless virtual grid. Call it with the consumer's `h`, its `props`, and
 * a `view` closure that draws the `viewport`, the `grid` with its `body`,
 * and a `row` for each index in `rows` holding a `cell` for each index in
 * `columns`.
 *
 * **Details**
 *
 * The parts object also carries `rows` and `columns`, the indices to render
 * in order, which are indices in the whole grid, and `scrolling`, whether
 * the grid is scrolling, for cells that skip costly content meanwhile.
 *
 * `row({ element, index })` and `cell({ element, index })` return
 * `element`. `grid`, `body`, `row` and `cell` write `role` only when no
 * other role is set on the element. `row` owns `aria-rowindex` and
 * `data-index`, `cell` owns `aria-colindex` and `data-index`, and
 * `viewport` owns `tabindex`. Sizes, padding and margins are added after the
 * consumer's inline style.
 *
 * It emits `ScrolledRows` and `ScrolledColumns` when the visible rows or
 * columns, an edge or `scrolling` changes, so a parent can load more rows
 * near the end.
 *
 * @stability unstable
 * @category components
 * @since 4.2.0
 */
export const VirtualGrid = Html.component({
  name: "VirtualGrid",
  props: VirtualGridProps,
  model: Model,
  message: Message,
  events: VirtualGridEvents,
  restore: ({ columns, rows }: Model): Model => ({
    rows: Virtualizer.restore(rows),
    columns: Virtualizer.restore(columns)
  })
}).make({
  init: ({ props }) => ({
    rows: Virtualizer.init(coreOf(props.rows)),
    columns: Virtualizer.init(coreOf(props.columns))
  }),
  update: ($, message) => {
    const events: Array<VirtualGridEvents> = []
    const fold = (
      model: Virtualizer.Model,
      axis: VirtualGridAxis,
      messages: ReadonlyArray<Virtualizer.Message>,
      _tag: VirtualGridEvents["_tag"]
    ) => {
      const core = coreOf(axis)
      return messages.reduce((model, message) => {
        const next = Virtualizer.update(model, core, message)
        for (const event of next.events) events.push({ ...event, _tag })
        return next.model
      }, model)
    }
    const model = {
      rows: fold($.model.rows, $.props.rows, message.rows, "ScrolledRows"),
      columns: fold(
        $.model.columns,
        $.props.columns,
        message.columns,
        "ScrolledColumns"
      )
    }
    return events.length === 0 ? model : $.set(model).emit(...events)
  },
  parts: (p, model) => {
    const { columns: columnProps, rows: rowProps } = p.props
    const id = p.id("virtual-grid")
    const rows = Virtualizer.plan(model.rows, coreOf(rowProps))
    const columns = Virtualizer.plan(model.columns, coreOf(columnProps))
    const argsOf = (plan: Virtualizer.Plan, axis: VirtualGridAxis): Axis => {
      const { first, fresh, last, offsetOf, request, total, waiting } = plan
      if (request === null) return { first, last, fresh, request, waiting }
      const { index, offset, scrollTo } = request
      const start = index === null ? offset ?? total : offsetOf(index)
      return {
        first,
        last,
        fresh,
        request: {
          scrollTo,
          start,
          end: index === null ? start : start + sizeOf(axis, index),
          align: index === null
            ? offset === null ? "end" : "start"
            : scrollTo.align ?? "start"
        },
        waiting
      }
    }

    const rowPart = p.part(["div"], (b, index: number) => {
      const gap = rows.gaps.get(index)
      return (b as Div)
        .attrs({ [rowAttr]: id, "data-index": String(index) })
        .forward((node) =>
          ownStyle(
            `display:flex;box-sizing:border-box;block-size:${sizeOf(rowProps, index)}px${
              gap === undefined ? "" : `;margin-block-start:${gap}px`
            }`
          )(
            defaults(node, { role: "row" }).attr(
              "aria-rowindex",
              String((rowProps.firstPosition ?? 1) + index)
            )
          )
        )
    })

    const cellPart = p.part(["div"], (b, index: number) => {
      const gap = index === columns.items[0] && columns.before > 0
        ? columns.before
        : columns.gaps.get(index)
      return (b as Div)
        .attrs({ [cellAttr]: id, "data-index": String(index) })
        .forward((node) =>
          ownStyle(
            `box-sizing:border-box;inline-size:${sizeOf(columnProps, index)}px${
              gap === undefined ? "" : `;margin-inline-start:${gap}px`
            }`
          )(
            defaults(node, { role: "cell" }).attr(
              "aria-colindex",
              String((columnProps.firstPosition ?? 1) + index)
            )
          )
        )
    })

    return {
      rows: rows.items,
      columns: columns.items,
      scrolling: model.rows.scrolling,
      viewport: p.part(["div"], (b) =>
        b.attrs({
          [viewportAttr]: id,
          tabindex: model.rows.overflowing ? "0" : "-1"
        })),
      grid: p.part(["div"], (b) =>
        (b as Div)
          .onMount(
            TrackVirtualGrid({
              id,
              rows: argsOf(rows, rowProps),
              columns: argsOf(columns, columnProps)
            })
          )
          .forward((node) =>
            ownStyle(`inline-size:${columns.total}px`)(
              defaults(node, { role: "table" }).attrs({
                "aria-rowcount": countOf(rowProps, rows),
                "aria-colcount": countOf(columnProps, columns)
              })
            )
          )),
      body: p.part(
        ["div"],
        (b) =>
          (b as Div).attr(bodyAttr, id).forward((node) =>
            ownStyle(
              `padding-block-start:${rows.before}px;padding-block-end:${rows.after}px`
            )(defaults(node, { role: "rowgroup" }))
          )
      ),
      row: View.wrapPart(
        rowPart,
        <B extends View.PartTarget<"div">>(
          { element, index }: { readonly element: B; readonly index: number }
        ): PartOf<B> => rowPart(element, index) as PartOf<B>
      ),
      cell: View.wrapPart(
        cellPart,
        <B extends View.PartTarget<"div">>(
          { element, index }: { readonly element: B; readonly index: number }
        ): PartOf<B> => cellPart(element, index) as PartOf<B>
      )
    }
  }
})
