/**
 * A panel that a button shows and hides, such as a section of settings or the
 * answer to a question.
 *
 * `Collapsible` is headless: it owns the panel's id, the ARIA, the data
 * attributes and the panel's size while it opens and closes, and the consumer
 * draws the markup. The consumer owns whether the panel is open, passes it as
 * `open`, and stores what the `Toggled` event reports.
 *
 * **Anatomy**
 *
 * | Part      | Element                                       |
 * | :-------- | :-------------------------------------------- |
 * | `root`    | any element, around the trigger and the panel |
 * | `trigger` | `<button>` that opens and closes the panel    |
 * | `panel`   | any element, with the content                 |
 *
 * Each part takes the consumer's builder and returns it with the part
 * applied, and the consumer adds the children:
 * `collapsible.panel(h.div)?.children("Content")`. The panel returns `undefined`
 * once it has closed, unless `keepMounted` or `hiddenUntilFound` is set. The
 * root is optional. A part's result is a builder, so it can also be another
 * kit call's `element`.
 *
 * **Data attributes**
 *
 * Each present with an empty value or absent:
 *
 * - `root` and `panel`: `data-open` / `data-closed`, `data-disabled`,
 *   `data-starting-style`, `data-ending-style`
 * - `trigger`: `data-panel-open`, `data-disabled`, `data-starting-style`,
 *   `data-ending-style`
 *
 * The panel also sets the CSS variables `--collapsible-panel-height` and
 * `--collapsible-panel-width`: the size of its content in px while it opens
 * and closes, and `auto` otherwise, so an open panel follows its content.
 * `data-starting-style` is present for the first frame after the panel opens,
 * and `data-ending-style` while it closes, so a transition can run from and to
 * a closed style: give the panel `height: var(--collapsible-panel-height)`,
 * `overflow: hidden` and a `transition` on `height`, and `height: 0` under
 * `[data-starting-style]` and `[data-ending-style]`.
 *
 * The size is read from `scrollHeight` and `scrollWidth`, which report `0` on
 * an inline box, so an inline panel such as a `<span>` needs `display: block`
 * to animate with `--collapsible-panel-height`.
 *
 * A keyframe animation works too, from or to `var(--collapsible-panel-height)`.
 * The panel stays in the page until its own transitions and animations finish,
 * then the collapsible emits `Settled`. One that loops doesn't count. For an
 * exit the kit can't see, set `holdExit` while it runs. A panel that is open on
 * the first render doesn't animate.
 *
 * **Keyboard**
 *
 * The trigger is a native button, so Enter and Space press it.
 *
 * **Find in page**
 *
 * With `hiddenUntilFound`, the closed panel stays in the page as
 * `hidden="until-found"`, so the browser's find-in-page searches it. A match
 * emits `Toggled` with the reason `"find-in-page"`, and the panel opens at once,
 * without its transition, when the consumer passes `open: true`. If it doesn't,
 * or the collapsible is disabled, the panel goes back to hidden. A browser
 * without `until-found` keeps the panel hidden, and find-in-page skips it. A
 * panel hidden until found isn't `display: none`, so a panel styled with its
 * own `display` needs `.panel[hidden]:not([hidden="until-found"]) { display: none }`
 * to hide when it is closed with `keepMounted: true`.
 *
 * **Collapsing below a breakpoint**
 *
 * Pass `keepMounted: "css"` for a panel that collapses below a breakpoint and
 * stays open above it, such as a section list that toggles behind a button
 * below `1200px` and always shows from `1200px` up. The closed panel stays in
 * the page with `data-closed` and no `hidden` attribute, so CSS decides
 * whether it shows on the first paint without a viewport subscription:
 *
 * - Hide the closed panel below the breakpoint with `display: none` or
 *   `visibility: hidden`, so its links leave the tab order; `height: 0` or
 *   `opacity: 0` alone leaves them focusable.
 * - Hide the trigger wherever the panel always shows (`>= 1200px`), so it
 *   doesn't report `aria-expanded="false"` beside a visible panel.
 * - For a panel with an exit transition, key the hiding class on
 *   `collapsible.mounted` rather than `[data-closed]`: `data-closed` appears
 *   two frames before `data-ending-style`, so hiding on `[data-closed]` hides
 *   the panel before its exit transition starts.
 *
 * **Example** (A section whose open state lives in the consumer's Model)
 *
 * ```ts import.meta.vitest
 * import { UiSchema } from "effect/ui"
 * import { Html, HtmlServer } from "effect/ui/html"
 * import { Collapsible } from "effect/ui/kit"
 * import { Effect, Schema } from "effect"
 *
 * const ShippingMessage = UiSchema.TaggedEnum({ ToggledDetails: { open: Schema.Boolean } })
 *
 * const Shipping = Html.component({
 *   name: "Shipping",
 *   model: Schema.Struct({ details: Schema.Boolean }),
 *   message: ShippingMessage
 * }).make({
 *   init: () => ({ details: true }),
 *   update: {
 *     ToggledDetails: ($, { open }) => $.evolve({ details: open })
 *   },
 *   view: (h, model) =>
 *     Collapsible(h, {
 *       props: { open: model.details },
 *       onEmit: {
 *         Toggled: ({ open }) => ShippingMessage.ToggledDetails({ open }),
 *         Settled: () => undefined
 *       },
 *       view: (collapsible) =>
 *         collapsible.root(h.div).children(
 *           collapsible.trigger(h.button.class("trigger")).children("Shipping details"),
 *           collapsible.panel(h.div.class("panel"))?.children("Standard shipping takes 3 to 5 days.")
 *         )
 *     })
 * })
 *
 * // The trigger points at the panel it opened.
 * const { html } = await Effect.runPromise(HtmlServer.renderToHtml(Shipping, {}))
 * const panel = /<div class="panel"[^>]* id="([^"]+)"/.exec(html)?.[1]
 * if (panel === undefined || !html.includes(`aria-controls="${panel}"`)) {
 *   throw new Error("the trigger doesn't point at the panel")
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
import { type Attributed, flag, idOf, ownStyle, withTokens } from "./internal/attributes.ts"
import { isHTMLElement, override } from "./internal/dom.ts"
import { frameOf, settling, statusOf, transitionAttrs } from "./internal/transition.ts"
import { buildOwn } from "./internal/tree.ts"

/**
 * Controls whether the panel is open and how it stays in the page while
 * closed.
 *
 * **Details**
 *
 * - `open`: whether the panel shows. Required: the consumer owns it.
 * - `disabled`: the trigger gets the native `disabled`, and neither a press
 *   nor a find-in-page match emits `Toggled`.
 * - `keepMounted`: `true` keeps the closed panel in the page with `hidden`.
 *   `"css"` keeps it in the page with `data-closed` and no `hidden`, so CSS
 *   decides whether it shows.
 * - `hiddenUntilFound`: the closed panel stays in the page as
 *   `hidden="until-found"`, so find-in-page can reveal it. It wins over
 *   `keepMounted`.
 * - `holdExit`: a closed panel stays in its ending state while this is `true`,
 *   for an exit animation that the consumer runs itself. Set it back to
 *   `false` once that animation ends, and the panel closes and the collapsible
 *   emits `Settled`.
 *
 * @stability unstable
 * @category schemas
 * @since 4.2.0
 */
export const CollapsibleProps = Schema.Struct({
  open: Schema.Boolean,
  disabled: Schema.optional(Schema.Boolean),
  keepMounted: Schema.optional(
    Schema.Union([Schema.Boolean, Schema.Literal("css")])
  ),
  hiddenUntilFound: Schema.optional(Schema.Boolean),
  holdExit: Schema.optional(Schema.Boolean)
})

/**
 * The props of a `Collapsible`.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type CollapsibleProps = typeof CollapsibleProps.Type

/**
 * Why a collapsible asks to open or close: a press on its trigger, or a
 * find-in-page match in its hidden panel.
 *
 * @stability unstable
 * @category schemas
 * @since 4.2.0
 */
export const CollapsibleToggleReason = Schema.Literals([
  "trigger-press",
  "find-in-page"
])

/**
 * Why a collapsible asks to open or close.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type CollapsibleToggleReason = typeof CollapsibleToggleReason.Type

/**
 * `Toggled` asks for the value in `open`, with the reason. Store it and pass it
 * back as the `open` prop. `Settled` reports that the transitions and
 * animations of an open or a close finished.
 *
 * @stability unstable
 * @category schemas
 * @since 4.2.0
 */
export const CollapsibleEvents = UiSchema.TaggedEnum({
  Toggled: { open: Schema.Boolean, reason: CollapsibleToggleReason },
  Settled: { open: Schema.Boolean }
})

/**
 * What a `Collapsible` emits.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type CollapsibleEvents = typeof CollapsibleEvents.Type

/**
 * Where a panel is in its open or close transition: `starting` for the first
 * frame after it opens, `ending` while it closes, and `null` otherwise.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type CollapsibleTransitionStatus = "starting" | "ending" | null

const Size = Schema.Struct({ height: Schema.Number, width: Schema.Number })

type Size = typeof Size.Type

const CollapsibleMessage = UiSchema.TaggedEnum({
  ClickedTrigger: {},
  MeasuredPanel: { size: Size },
  RenderedFirstFrame: {},
  RenderedSize: {},
  FinishedTransition: { open: Schema.Boolean },
  MatchedFind: {},
  StayedHidden: {}
})

type CollapsibleMessage = typeof CollapsibleMessage.Type

const CollapsibleModel = Schema.Struct({
  mounted: Schema.Boolean,
  started: Schema.Boolean,
  ending: Schema.Boolean,
  size: Schema.NullOr(Size),
  instant: Schema.Boolean,
  openOnLoad: Schema.Boolean
})

type CollapsibleModel = typeof CollapsibleModel.Type

const px = (value: number | undefined): string => value === undefined ? "auto" : value + "px"

const panelStyle = (model: CollapsibleModel, open: boolean): string =>
  [
    "--collapsible-panel-height:" + px(model.size?.height),
    "--collapsible-panel-width:" + px(model.size?.width),
    ...(model.openOnLoad || (open && !model.started && model.size === null)
      ? ["animation-name:none"]
      : []),
    ...(model.instant
      ? ["transition-duration:0s", "animation-duration:0s"]
      : [])
  ].join(";")

const layoutReset = {
  "justify-content": "initial",
  "align-items": "initial",
  "align-content": "initial",
  "justify-items": "initial"
}

// A panel that aligns its content to the end, as a slide-down panel does,
// reports less than its content's size unless the alignment is reset.
const measure = (panel: HTMLElement): Size => {
  const restore = override(panel, layoutReset, "important")
  const size = { height: panel.scrollHeight, width: panel.scrollWidth }
  restore()
  return size
}

const TrackPanelArgs = {
  open: Schema.Boolean,
  mounted: Schema.Boolean,
  started: Schema.Boolean,
  holdExit: Schema.Boolean,
  hiddenUntilFound: Schema.Boolean
}

type TrackPanelArgs = Schema.Struct<typeof TrackPanelArgs>["Type"]

const TrackPanel = Mount.makeStream(
  "TrackPanel",
  { args: TrackPanelArgs },
  (node: unknown, args, changes) =>
    Stream.callback<CollapsibleMessage>((queue) => {
      if (!isHTMLElement(node)) return Effect.void
      const frame = frameOf(node.ownerDocument.defaultView)
      let step = 0
      const twoFrames = (f: () => void) => {
        const id = ++step
        frame(() =>
          frame(() => {
            if (id === step) f()
          })
        )
      }
      let current: TrackPanelArgs = args
      const send = (message: CollapsibleMessage) => Queue.offerUnsafe(queue, message)

      const opened = () => {
        send(CollapsibleMessage.MeasuredPanel({ size: measure(node) }))
        twoFrames(() => {
          if (current.open && !current.started) {
            send(CollapsibleMessage.RenderedFirstFrame())
          }
        })
      }
      const closed = () => {
        send(CollapsibleMessage.MeasuredPanel({ size: measure(node) }))
        twoFrames(() => {
          if (!current.open) send(CollapsibleMessage.RenderedSize())
        })
      }

      // The browser removes `hidden` as it reveals a match, behind the renderer's
      // back, so the renderer won't put it back if the open never arrives. The
      // starting style comes off at once, or the match would measure zero-sized.
      let reveal = 0
      let revealTimer: ReturnType<typeof setTimeout> | undefined
      const cancelReveal = () => {
        reveal++
        clearTimeout(revealTimer)
      }
      const onBeforeMatch = (event: Event) => {
        if (event.target !== node) return
        node.removeAttribute("data-starting-style")
        send(CollapsibleMessage.MatchedFind())
        cancelReveal()
        const id = reveal
        revealTimer = setTimeout(() =>
          frame(() => {
            if (id !== reveal) return
            if (current.hiddenUntilFound && node.isConnected) {
              node.setAttribute("data-starting-style", "")
              node.setAttribute("hidden", "until-found")
            }
            send(CollapsibleMessage.StayedHidden())
          }), 0)
      }

      const transition = settling(
        node,
        () => node,
        frame,
        (open) => send(CollapsibleMessage.FinishedTransition({ open }))
      )
      const onChange = (next: TrackPanelArgs) => {
        const previous = current
        current = next
        if (next.open) cancelReveal()
        if (!previous.open && next.open) opened()
        else if (previous.open && !next.open) closed()
        transition.follow(previous, next)
      }

      const controller = new AbortController()

      return Effect.acquireRelease(
        Effect.sync(() => {
          node.addEventListener("beforematch", onBeforeMatch, {
            signal: controller.signal
          })
          if (current.open && !current.started) opened()
        }).pipe(
          Effect.tap(() =>
            Effect.forkScoped(
              Stream.runForEach(changes, (next) => Effect.sync(() => onChange(next)))
            )
          )
        ),
        () =>
          Effect.sync(() => {
            controller.abort()
            step++
            cancelReveal()
            transition.cancel()
          })
      )
    })
)

/**
 * A headless collapsible. Call it with the consumer's `h` and a `view` closure
 * that draws the trigger with `collapsible.trigger` and the panel with
 * `collapsible.panel`, usually inside `collapsible.root`.
 *
 * **Details**
 *
 * The parts also return plain values for markup that depends on them: `open`,
 * `disabled`, `mounted` (the panel shows, through its exit transition) and
 * `transitionStatus`.
 *
 * Each part's attributes win over the ones the consumer set on the builder it
 * passes in, including the ones a state leaves absent: the data attributes on
 * every part; on the trigger `type`, `disabled`, `aria-disabled`, which it
 * removes, `aria-expanded` and `aria-controls`, which it sets only while the
 * panel is open; on the panel `hidden`, and `inert` while closing. The panel
 * keeps a consumer `id` and gets a generated one otherwise; the trigger's
 * `aria-controls` always points at the panel's final `id`, even when built
 * before the panel, wrapped with `forward`, or rendered without `root`. The
 * panel's CSS variables, and the `animation-name` and durations it overrides
 * to skip an animation, are added after the consumer's inline style. A
 * handler the consumer adds to a part runs after the collapsible's own.
 *
 * On the server and on a host that doesn't run mounts, a panel that opens
 * stays at `data-starting-style`, and one that closes stays in the page.
 *
 * History restore saves nothing of it: after Back, forward or a reload it
 * starts from `init`.
 *
 * @stability unstable
 * @category components
 * @since 4.2.0
 */
export const Collapsible = Html.component({
  name: "Collapsible",
  props: CollapsibleProps,
  model: CollapsibleModel,
  message: CollapsibleMessage,
  events: CollapsibleEvents,
  restore: false
}).make({
  init: ($) => ({
    mounted: $.props.open,
    started: $.props.open,
    ending: false,
    size: null,
    instant: false,
    openOnLoad: $.props.open
  }),
  update: {
    ClickedTrigger: ($) =>
      $.props.disabled === true
        ? $.model
        : $.emit(
          CollapsibleEvents.Toggled({
            open: !$.props.open,
            reason: "trigger-press"
          })
        ),
    MeasuredPanel: ($, { size }) =>
      $.evolve(
        $.props.open
          ? { size, mounted: true, ending: false }
          : {
            size,
            mounted: true,
            ending: false,
            instant: false,
            openOnLoad: false
          }
      ),
    RenderedFirstFrame: ($) => $.props.open ? $.evolve({ started: true }) : $.model,
    RenderedSize: ($) => !$.props.open && $.model.mounted ? $.evolve({ ending: true }) : $.model,
    FinishedTransition: ($, { open }) => {
      if (open !== $.props.open) return $.model
      if (open) {
        return $.evolve({ size: null, instant: false }).emit(
          CollapsibleEvents.Settled({ open })
        )
      }
      return $.model.ending && $.props.holdExit !== true
        ? $.evolve({
          mounted: false,
          started: false,
          ending: false,
          size: null
        }).emit(
          CollapsibleEvents.Settled({ open })
        )
        : $.model
    },
    MatchedFind: ($) =>
      $.props.open || $.props.disabled === true
        ? $.model
        : $.evolve({ started: true, instant: true }).emit(
          CollapsibleEvents.Toggled({ open: true, reason: "find-in-page" })
        ),
    StayedHidden: ($) => $.props.open ? $.model : $.evolve({ started: false, instant: false })
  },
  parts: (p, model) => {
    const props = p.props
    const open = props.open
    const disabled = props.disabled === true
    const hiddenUntilFound = props.hiddenUntilFound === true
    const mounted = open || model.mounted
    const transitionStatus: CollapsibleTransitionStatus = statusOf(
      { mounted: model.ending, started: model.started },
      props
    )
    let panelId = p.id("panel")
    const states = <B extends Attributed<B>>(builder: B): B =>
      transitionAttrs(builder, open, transitionStatus).attr(
        "data-disabled",
        flag(disabled)
      )

    // The open triggers built so far: each one's own copy of its attributes,
    // rewritten in place when the panel's id turns out to be another.
    const triggers: Array<{
      readonly attrs: Record<string, string>
      readonly consumer: string | undefined
    }> = []
    const setPanelId = (id: string) => {
      if (id === panelId) return
      panelId = id
      for (const { attrs, consumer } of triggers) {
        attrs["aria-controls"] = withTokens(consumer, id)!
      }
    }

    const root = p.part(states)

    const trigger = p.part("button", (b) =>
      b
        .attrs({
          "data-panel-open": flag(open),
          "data-disabled": flag(disabled),
          "data-starting-style": flag(transitionStatus === "starting"),
          "data-ending-style": flag(transitionStatus === "ending"),
          type: "button",
          "aria-expanded": open ? "true" : "false",
          "aria-disabled": undefined
        })
        .disabled(disabled)
        .on("click", CollapsibleMessage.ClickedTrigger())
        .forward((node) => {
          if (!open) return node
          const { built, own } = buildOwn(node)
          if (own === undefined) return built
          const consumer = own.attrs["aria-controls"]
          const attrs = {
            ...own.attrs,
            "aria-controls": withTokens(consumer, panelId)!
          }
          ;(own as { attrs: Readonly<Record<string, string>> }).attrs = attrs
          triggers.push({ attrs, consumer })
          return built
        }))

    const panelPart = p.part((b, id: string) =>
      states(b)
        .attrs({
          id,
          hidden: mounted
            ? undefined
            : hiddenUntilFound
            ? "until-found"
            : flag(props.keepMounted !== "css"),
          inert: flag(!open && model.mounted),
          "data-starting-style": flag(
            transitionStatus === "starting" || (!mounted && hiddenUntilFound)
          )
        })
        .forward((node) => {
          const { built, own } = buildOwn(
            ownStyle(panelStyle(model, open))(node)
          )
          setPanelId(own?.attrs.id || id)
          return built
        })
        .onMount(
          TrackPanel({
            open,
            mounted: model.ending,
            started: model.started,
            holdExit: props.holdExit === true,
            hiddenUntilFound
          })
        )
    )
    const panel = View.wrapPart(
      panelPart,
      <B extends View.PartTarget<string>>(
        element: B
      ): ReturnType<B["attr"]> | undefined => {
        const id = idOf(element)
        if (id !== null) setPanelId(id)
        const out = panelPart(element, panelId)
        return mounted || hiddenUntilFound || props.keepMounted
          ? out
          : undefined
      }
    )

    return { open, disabled, mounted, transitionStatus, root, trigger, panel }
  }
})
