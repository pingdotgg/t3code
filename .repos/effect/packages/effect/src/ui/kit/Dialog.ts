/**
 * A popup that opens on top of the page and asks for the user's attention,
 * such as a form, a confirmation or a detail view.
 *
 * `Dialog` is headless: it owns the ids, the ARIA, the data attributes, focus,
 * dismissal and the popup's place in the top layer, and the consumer draws
 * the markup. The consumer owns whether the dialog is open, passes it as
 * `open`, and stores what the `RequestedOpen` and `RequestedClose` events
 * ask for. The dialog stays as it is until `open` changes, so a consumer can
 * refuse a close, such as an editor with unsaved changes asking first.
 *
 * **Anatomy**
 *
 * | Part           | Element                                              |
 * | :------------- | :--------------------------------------------------- |
 * | `trigger`      | `<button>` that opens the dialog                       |
 * | `portal`       | `<div>` in the top layer, around the parts below     |
 * | `backdrop`     | `<div>` that covers the page                           |
 * | `viewport`     | `<div>` that positions the popup                       |
 * | `popup`        | `<div>` with the dialog role and the dialog's content  |
 * | `title`        | a heading, `<h1>` to `<h6>`, that labels the dialog          |
 * | `description`  | `<p>` that describes the dialog                        |
 * | `close`        | `<button>` that closes the dialog                      |
 * | `initialFocus` | any element, focused when the dialog opens           |
 * | `finalFocus`   | any element, focused when the dialog closes          |
 *
 * Each part takes the consumer's builder and returns it with the part
 * applied, and the consumer adds the children:
 * `dialog.portal(h.div)?.children(dialog.popup(h.div).children(dialog.title(h.h2).children("Settings")))`.
 * The portal returns `undefined` while the dialog is closed, unless
 * `keepMounted`, and the backdrop returns `undefined` in a nested dialog, unless
 * `forceRenderBackdrop`. `backdrop` and `viewport` are optional. A part's result
 * is a builder, so it can also be another kit call's `element`, such as a
 * ui-kit Button's.
 *
 * The portal is a presentational `<div>` shown as a manual popover, in every
 * mode, so it sits in the top layer and needs no portal to another place in
 * the document. The popup is the element with `role="dialog"`, so the dialog's
 * accessible bounds are the popup's.
 * With `topLayer: false` it stays in place instead, as **In place** below
 * describes.
 * The kit resets its box inline to a strip along the viewport's top edge,
 * with no height and nothing visible of its own, so it takes no presses: an
 * unstyled popup shows there, as wide as the viewport. Style the backdrop,
 * viewport and popup as fixed-position layers:
 * `.viewport { position: fixed; inset: 0; display: grid; place-items: center }`.
 * With `modal: true`, the kit draws a transparent layer over the whole
 * viewport as the portal's last child, with `z-index: -2`.
 * It intercepts presses on the page behind. Adding or removing the layer
 * when `modal` changes preserves the popup's elements.
 *
 * **Data attributes**
 *
 * Each present with an empty value or absent:
 *
 * - `trigger`: `data-popup-open`
 * - `backdrop`: `data-open` / `data-closed`, `data-starting-style`,
 *   `data-ending-style`
 * - `viewport` and `popup`: the backdrop's, and `data-nested` and
 *   `data-nested-dialog-open`
 *
 * The popup also sets the CSS variable `--nested-dialogs`, the number of
 * dialogs open inside this one. `data-starting-style` is present for the first
 * frame after the dialog opens and `data-ending-style` while it closes, so a
 * transition can start from and end in a hidden style. The dialog stays shown
 * until the popup's own transitions and animations finish, then closes and
 * emits `Settled`. One that loops, such as a spinner's, doesn't count. For an
 * exit the kit can't see, such as one run by an animation library, set
 * `holdExit` while it runs: the dialog stays in its ending state until it is
 * cleared.
 *
 * **Keyboard**
 *
 * The trigger and the close button are native buttons, so Enter and Space
 * press them. Escape asks the topmost open dialog to close, wherever focus is,
 * unless an input method is composing, focus is in a popover drawn above
 * the dialog, such as a toast, or something already cancelled it with
 * `preventDefault`. A refused close keeps the dialog open as often as Escape
 * is pressed.
 *
 * When the dialog opens, focus moves to the `initialFocus` element, or else
 * to the first element in the popup that Tab reaches, or else to the popup.
 * Focus already inside the popup stays. Opened by touch, it focuses the popup
 * instead of the first field, so the on-screen keyboard doesn't open, but
 * still focuses an `initialFocus` element. `initialFocus: false` leaves focus
 * where it is unless `modal: true`, which focuses the popup because the
 * background is inert. When the focused element inside is removed or hidden,
 * focus moves to the popup.
 *
 * As soon as the close starts, focus moves to the `finalFocus` element,
 * unless the dialog closed because focus left it, or because a press outside
 * gave focus to an element of the page. Otherwise, if focus was inside the
 * dialog, it moves to the trigger that opened it, or else to what had focus
 * before it opened. Focus that a press outside gave to the page or to
 * another dialog stays there. A dialog removed while focus is inside gives
 * focus back the same way. A touch that closes the dialog moves focus
 * once the finger lifts, so a tap on a field of the page keeps the field
 * focused. The popup is `inert` while the dialog closes, so during the exit
 * transition Tab skips it and screen readers don't reach it. Tab stays
 * inside a dialog with `modal: true` or `modal: "trap-focus"`. With `modal: true`,
 * the dialog also takes focus back when an outside press or script focuses
 * an ancestor of its portal. These ancestors can't be `inert` without
 * disabling the dialog too. It also takes back focus a script moves from
 * the page or a popup iframe into an iframe behind it. Focus returns
 * to the last focused element in the dialog's own document, or to the popup.
 * It does not return to a field inside a popup iframe. When focus leaves a
 * cross-origin popup iframe, the dialog takes it back on the next animation
 * frame. Keys pressed before then reach the background iframe.
 *
 * The dialog can follow focus through open shadow roots and its own closed
 * shadow root. It cannot follow focus leaving an iframe inside a child
 * component's closed shadow root for a background iframe.
 *
 * **Modes**
 *
 * - `modal: true`, the default: the page behind is `inert`, so it takes no
 *   presses or focus and is hidden from screen readers and find-in-page, and
 *   it doesn't scroll. Focus stays inside.
 * - `modal: "trap-focus"`: focus stays inside and the page is hidden from
 *   screen readers with `aria-hidden`, but the page behind still scrolls and
 *   takes clicks.
 * - `modal: false`: the page stays usable, and the dialog asks to close when
 *   focus leaves it.
 *
 * The popup has `aria-modal="true"` in the first two modes. Live regions, such
 * as the toasts, are never hidden, and what the page adds while the dialog is
 * open is hidden too. So is a popover shown above it, except the DevTools
 * inspector. A dialog opened later with `modal: false` stays usable above a
 * modal one. The scroll lock keeps the space of the scrollbar, so the page
 * doesn't shift, and leaves a lock the page already has alone. It also stops
 * one-finger drags outside the popup, which scroll the page on iOS Safari
 * otherwise. Give a scrolling popup `overscroll-behavior: contain` so its
 * scroll doesn't carry on to the page there. Background hiding and scroll
 * locking end as soon as the close starts, so the page takes presses and
 * scrolls during the exit transition.
 *
 * A press outside the popup asks the topmost dialog to close: a click with
 * the main mouse button that starts and ends outside, or one finger. A press
 * on a scrollbar doesn't count. With `modal: true`, only a press on the
 * kit's layer, the backdrop or the portal around the popup counts, so a press
 * on a toast above it doesn't close it. In the other modes, any press outside
 * counts, a toast's too, even in a toast viewport drawn after the dialog
 * opened, except one on an element added to the page since the dialog
 * opened, in a new root or inside one already there. An element the renderer
 * reuses for new content counts as already there. Focus that such a press
 * moves out of the dialog doesn't close it either, but moving focus there
 * with the keyboard does. `disablePointerDismissal` turns that off, and the
 * close on focus leaving with it.
 *
 * In the modes other than `modal: true`, a press directly on the page that
 * closes the dialog still reaches what it landed on, as in Base UI: a tap or
 * a click on a button of the page closes the dialog and presses the button.
 * With `modal: true`, or when a tap lands on the dialog's own backdrop or
 * viewport, a finger closes the dialog as it touches and the tap's click is
 * dropped, so it doesn't land on the page behind it.
 *
 * On Android, in a browser with `CloseWatcher` such as Chrome, the back
 * gesture asks the topmost open dialog to close, with `close-watcher`, and a
 * refused close keeps it open as often as back is used. Firefox on Android
 * has no `CloseWatcher`, so back doesn't reach the dialog there. On desktop
 * and iOS, close requests other than Escape don't reach it.
 *
 * **In place**
 *
 * With `topLayer: false`, the portal is a `<div>` where the view draws it,
 * `hidden` while the dialog doesn't show, like Base UI's portal given a
 * `container`, so an ancestor's `overflow`, `position` and stacking context
 * apply to it. Its box is reset
 * to none of its own, so the backdrop, viewport and popup are positioned
 * against the nearest positioned ancestor:
 * `.card { position: relative; overflow: hidden }` with
 * `.viewport { position: absolute; inset: 0 }` keeps the dialog inside the
 * card. Popups in the top layer, such as the toasts, stay above it.
 *
 * A dialog in place is never modal, whatever `modal` says: no scroll lock,
 * nothing hidden or inert and no layer over the viewport. It still asks to
 * close on Escape, a press outside and focus leaving it.
 *
 * **Nesting**
 *
 * A dialog drawn inside another one's popup is nested. It finds the dialog
 * above it by itself: the outer popup gets `data-nested-dialog-open` and
 * `--nested-dialogs`, the inner one `data-nested`, and only the inner one hears
 * Escape, outside presses and Android's back gesture. Two dialogs under one
 * parent each take a `key`. Of two dialogs open side by side, the one opened
 * later is on top, as in the browser's top layer, and only it hears them. Focus
 * a dialog moves by itself, into it as it opens or back to its trigger as it
 * closes, doesn't close another one with `modal: false`. Focus the user
 * moves out of it still does.
 *
 * A widget of the consumer's own joins the same stack with
 * `Dismissal.TrackDismissal`. Drawn in the popup, such as an inline editor,
 * it is above the dialog and hears them instead, while Tab still stays inside
 * a modal dialog.
 *
 * **Triggers drawn elsewhere**
 *
 * A `DialogTrigger` opens a dialog from another part of the page. Give the
 * dialog an `id` and the trigger the same `popupId`: the dialog then counts a
 * press on the trigger as the trigger's, not a press outside, and gives focus
 * back to it when it closes. Store the press's method and pass it as the
 * dialog's `openMethod`, so an open by touch is treated as one.
 *
 * **Example** (A settings dialog whose open state lives in the consumer's Model)
 *
 * ```ts import.meta.vitest
 * import { UiSchema } from "effect/ui"
 * import { Html, HtmlServer } from "effect/ui/html"
 * import { Dialog } from "effect/ui/kit"
 * import { Effect, Schema } from "effect"
 *
 * const ToolbarMessage = UiSchema.TaggedEnum({ RequestedOpenSettings: {}, RequestedCloseSettings: {} })
 *
 * const Toolbar = Html.component({
 *   name: "Toolbar",
 *   model: Schema.Struct({ settings: Schema.Boolean }),
 *   message: ToolbarMessage
 * }).make({
 *   init: () => ({ settings: true }),
 *   update: {
 *     RequestedOpenSettings: ($) => $.evolve({ settings: true }),
 *     RequestedCloseSettings: ($) => $.evolve({ settings: false })
 *   },
 *   view: (h, model) =>
 *     Dialog(h, {
 *       props: { open: model.settings },
 *       onEmit: {
 *         RequestedOpen: () => ToolbarMessage.RequestedOpenSettings(),
 *         RequestedClose: () => ToolbarMessage.RequestedCloseSettings(),
 *         Settled: () => undefined
 *       },
 *       view: (dialog) =>
 *         h.div(
 *           dialog.trigger(h.button.class("button")).children("Settings"),
 *           dialog.portal(h.div)?.children(
 *             dialog.viewport(h.div.class("viewport")).children(
 *               dialog.popup(h.div.class("popup")).children(
 *                 dialog.title(h.h2).children("Settings"),
 *                 dialog.close(h.button.class("button")).children("Close")
 *               )
 *             )
 *           )
 *         )
 *     })
 * })
 *
 * // The popup keeps the consumer's class, and the dialog is labelled by its title.
 * const { html } = await Effect.runPromise(HtmlServer.renderToHtml(Toolbar, {}))
 * const title = /<h2 id="([^"]+)"/.exec(html)?.[1]
 * if (title === undefined || !html.includes(`aria-labelledby="${title}"`) || !html.includes(`class="popup"`)) {
 *   throw new Error("the dialog isn't labelled by its title")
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
import type * as Component from "../Component.ts"
import * as Html from "../html/Html.ts"
import * as Mount from "../Mount.ts"
import * as UiSchema from "../UiSchema.ts"
import * as View from "../View.ts"
import { type Attributed, attrOf, flag, idOf, noSelect, withStyle, withTokens } from "./internal/attributes.ts"
import { blockers } from "./internal/blocker.ts"
import {
  activeOf,
  type BlockedReturns,
  byAttribute,
  collectBlockedReturns,
  deepest,
  focusable,
  focusedOf,
  isElement,
  isHTMLElement,
  listenTrees,
  ringFor,
  rootOf,
  showsIn,
  tabbablesIn
} from "./internal/dom.ts"
import { methodOf, onPressClick, onScrollbar, trackComposing } from "./internal/interaction.ts"
import { type Claim, handOff, join, type Layer, rewatch, type Stack, stackOf, topFor } from "./internal/layers.ts"
import { blocked, holdLayer, modalOf, nextLayerOrder } from "./internal/modal.ts"
import { dialogBox, dialogPortal, inKept, layered, portalStyle, raiseAboveShown } from "./internal/topLayer.ts"
import { frameOf, settling, statusOf, transitionAttrs } from "./internal/transition.ts"

/**
 * How a dialog limits the page behind it: `true` for a modal, `"trap-focus"`
 * to keep focus inside but leave the page usable, `false` for neither.
 *
 * @stability unstable
 * @category schemas
 * @since 4.2.0
 */
export const DialogModal = Schema.Union([
  Schema.Boolean,
  Schema.Literal("trap-focus")
])

/**
 * How a dialog limits the page behind it.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type DialogModal = typeof DialogModal.Type

/**
 * How the user opened or closed a dialog. `keyboard` covers Enter and Space
 * on a button and Escape.
 *
 * @stability unstable
 * @category schemas
 * @since 4.2.0
 */
export const DialogInteraction = Schema.Literals([
  "mouse",
  "touch",
  "pen",
  "keyboard"
])

/**
 * How the user opened or closed a dialog.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type DialogInteraction = typeof DialogInteraction.Type

/**
 * Controls whether the dialog is open, how it treats the page behind it, and
 * where focus goes.
 *
 * **Details**
 *
 * - `open`: whether the dialog shows. Required: the consumer owns it.
 * - `modal`: `true` by default, `"trap-focus"` or `false`, as the module
 *   describes.
 * - `disablePointerDismissal`: a press outside the popup doesn't ask to
 *   close, and neither does focus leaving a dialog with `modal: false`.
 * - `triggerId`: the `id` of the trigger the dialog is open for, when it has
 *   several. Only that trigger gets `aria-expanded` and `data-popup-open`, and
 *   focus goes back to it. With none, every trigger reports the dialog open.
 * - `keepMounted`: the portal stays in the page while the dialog is closed,
 *   hidden.
 * - `forceRenderBackdrop`: a nested dialog draws its backdrop too.
 * - `nested`: `false` keeps a dialog drawn inside another one out of the
 *   nesting: the outer popup doesn't count it, neither gets the nesting
 *   attributes, and its backdrop draws. It is still on top, so only it hears
 *   Escape and outside presses. For a popup that isn't a second dialog to
 *   the user, such as a date picker in a form.
 * - `initialFocus`: `false` leaves focus where it is when the dialog opens,
 *   or with `modal: true` focuses the popup. Clearing it while the dialog is
 *   open moves focus in as an open does.
 * - `finalFocus`: `false` leaves focus where it is when the dialog closes.
 * - `id`: the popup's `id`, generated when left out. Set it to pair the
 *   dialog with a `DialogTrigger` drawn somewhere else, as its `popupId`.
 * - `openMethod`: how the user opened the dialog, for a dialog opened from a
 *   `DialogTrigger`, whose press reports it. It wins over the one the
 *   dialog's own trigger records, and decides the focus of a touch open.
 * - `holdExit`: a closed dialog stays shown, in its ending state, while this
 *   is `true`, for an exit animation that the consumer runs itself. Set it
 *   back to `false` once that animation ends, and the dialog closes and
 *   emits `Settled`.
 * - `topLayer`: `false` draws the dialog in place instead of in the top
 *   layer, and makes it non-modal, as the module's **In place** describes.
 *   `true` when left out.
 *
 * @stability unstable
 * @category schemas
 * @since 4.2.0
 */
export const DialogProps = Schema.Struct({
  open: Schema.Boolean,
  modal: Schema.optional(DialogModal),
  disablePointerDismissal: Schema.optional(Schema.Boolean),
  triggerId: Schema.optional(Schema.NullOr(Schema.String)),
  keepMounted: Schema.optional(Schema.Boolean),
  forceRenderBackdrop: Schema.optional(Schema.Boolean),
  nested: Schema.optional(Schema.Boolean),
  initialFocus: Schema.optional(Schema.Boolean),
  finalFocus: Schema.optional(Schema.Boolean),
  id: Schema.optional(Schema.String),
  openMethod: Schema.optional(Schema.NullOr(DialogInteraction)),
  holdExit: Schema.optional(Schema.Boolean),
  topLayer: Schema.optional(Schema.Boolean)
})

/**
 * The props of a `Dialog`.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type DialogProps = typeof DialogProps.Type

/**
 * Why a dialog asks to close: a press on its open trigger, a press outside
 * the popup, Escape, a press on the close part, focus leaving a dialog with
 * `modal: false`, or a close request from the browser, such as Android's back
 * gesture.
 *
 * @stability unstable
 * @category schemas
 * @since 4.2.0
 */
export const DialogDismissReason = Schema.Literals([
  "trigger-press",
  "outside-press",
  "escape-key",
  "close-press",
  "focus-out",
  "close-watcher"
])

/**
 * Why a dialog asks to close.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type DialogDismissReason = typeof DialogDismissReason.Type

/**
 * `RequestedOpen` asks for the dialog to open, from a press on a trigger, with
 * the trigger's `id` if it has one. `RequestedClose` asks for it to close,
 * with the reason. The consumer decides whether to change `open`. `Settled`
 * reports that the transitions and animations of an open or a close finished.
 *
 * @stability unstable
 * @category schemas
 * @since 4.2.0
 */
export const DialogEvents = UiSchema.TaggedEnum({
  RequestedOpen: { triggerId: Schema.NullOr(Schema.String) },
  RequestedClose: { reason: DialogDismissReason },
  Settled: { open: Schema.Boolean }
})

/**
 * What a `Dialog` emits.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type DialogEvents = typeof DialogEvents.Type

/**
 * Where a dialog is in its open or close transition: `starting` for the first
 * frame after it opens, `ending` while it closes, and `null` otherwise.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type DialogTransitionStatus = "starting" | "ending" | null

const DialogMessage = UiSchema.TaggedEnum({
  ClickedTrigger: {
    triggerId: Schema.NullOr(Schema.String),
    key: Schema.String,
    pointerType: Schema.String
  },
  ClickedClose: { pointerType: Schema.String },
  PressedEscape: {},
  PressedOutside: { pointerType: Schema.String },
  FocusedOutside: {},
  CancelledCloseWatcher: {},
  ShowedPortal: {},
  BlurredTrigger: {},
  RenderedFirstFrame: {},
  FinishedTransition: { open: Schema.Boolean },
  ChangedNested: { count: Schema.Number }
})

type DialogMessage = typeof DialogMessage.Type

const DialogModel = Schema.Struct({
  mounted: Schema.Boolean,
  started: Schema.Boolean,
  nestedOpen: Schema.Number,
  trigger: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(DialogDismissReason),
  openMethod: Schema.NullOr(DialogInteraction),
  closeMethod: Schema.NullOr(DialogInteraction)
})

type DialogModel = typeof DialogModel.Type

type DialogUpdate = Component.Update<
  DialogModel,
  DialogMessage,
  DialogEvents,
  DialogProps
>

const topmost = (model: DialogModel): boolean => model.nestedOpen === 0

const dismiss = (
  $: DialogUpdate,
  reason: DialogDismissReason,
  closeMethod: DialogInteraction | null
) =>
  $.evolve({ reason, closeMethod }).emit(
    DialogEvents.RequestedClose({ reason })
  )

const blocker = blockers("data-dialog-blocker")

const closestOf = (
  target: Node,
  selector: string
): Element | null | undefined => (isElement(target) ? target : target.parentElement)?.closest(selector)

const inNested = (dialog: Element, element: Element): boolean => element.parentElement?.closest(dialogPortal) !== dialog

const tabbables = (dialog: Element, root: Element): Array<HTMLElement> =>
  tabbablesIn(root).filter((element) => !inNested(dialog, element))

const TrackDialogArgs = {
  modal: DialogModal,
  open: Schema.Boolean,
  mounted: Schema.Boolean,
  started: Schema.Boolean,
  topmost: Schema.Boolean,
  dismissible: Schema.Boolean,
  initialFocus: Schema.Boolean,
  finalFocus: Schema.Boolean,
  openMethod: Schema.NullOr(DialogInteraction),
  closeMethod: Schema.NullOr(DialogInteraction),
  closedByFocusOut: Schema.Boolean,
  closedByOutsidePress: Schema.Boolean,
  triggerId: Schema.NullOr(Schema.String),
  holdExit: Schema.Boolean,
  popupId: Schema.String
}

type TrackDialogArgs = Schema.Struct<typeof TrackDialogArgs>["Type"]

const orderOf = ({ layers }: Stack, node: Element): number => layers.findIndex((layer) => layer.node === node)

const inDialogAbove = (
  stack: Stack,
  node: HTMLElement,
  target: Node
): boolean => {
  const other = closestOf(target, dialogPortal)
  if (other == null || other === node || other.contains(node)) return false
  const index = orderOf(stack, other)
  return index === -1 || index > orderOf(stack, node)
}

// A popover outside the stack, such as a toast, or in it for Escape only,
// such as a tooltip. A full layer, such as a `Dismissal` popover, leaves
// Escape to the stack.
const inOtherLayer = (
  stack: Stack,
  node: HTMLElement,
  target: Node
): boolean => {
  const other = closestOf(target, "[popover]")
  return other != null && other !== node && !other.contains(node) &&
    !node.contains(other) &&
    !stack.layers.some((layer) =>
      !layer.escapeOnly && layer.node.contains(target) &&
      !layer.node.contains(node)
    )
}

// Capture focus before the host commit shows the portal and moves focus inside.
const TrackDialog = Mount.makeStream(
  "TrackDialog",
  { args: TrackDialogArgs, beforeCommit: true },
  (node: HTMLElement, args, changes) =>
    Stream.callback<DialogMessage>((queue) => {
      const document = node.ownerDocument
      const frame = frameOf(document.defaultView)
      const stack = stackOf(document)
      let current: TrackDialogArgs = args
      const send = (message: DialogMessage) => Queue.offerUnsafe(queue, message)
      const focusedNow = (): Element | null => focusedOf(node)
      const popup = (): HTMLElement =>
        (rootOf(node).getElementById(current.popupId) as HTMLElement | null) ??
          node
      const takes = (element: HTMLElement, visible?: boolean): boolean => {
        handOff(element, visible)
        return focusedNow() === element
      }
      const order = nextLayerOrder()
      // A dialog takes every claim, also the ones it ignores, such as a press
      // outside with `disablePointerDismissal`, so they don't reach a layer below.
      const entry: Layer = {
        node,
        open: () => current.open,
        takes: () => true,
        cancelled: () => send(DialogMessage.CancelledCloseWatcher())
      }
      const topmost = (claim: Claim, event?: Event) => current.topmost && topFor(stack, claim, event) === entry
      const controls = `[aria-controls="${CSS.escape(args.popupId)}"]`
      const anyTrigger = `${controls},[data-dialog-trigger="${CSS.escape(args.popupId)}"]`
      const onTrigger = (target: Node): boolean =>
        closestOf(target, anyTrigger) != null ||
        trigger?.contains(target) === true
      const findTrigger = (): HTMLElement | null => {
        const root = rootOf(node)
        const focused = focusedNow()
        return (current.triggerId === null
          ? null
          : root.getElementById(current.triggerId)) ??
          (isHTMLElement(focused) && focused.matches(controls)
            ? focused
            : root.querySelector<HTMLElement>(controls))
      }
      let trigger = findTrigger()
      const active = focusedNow()
      const activeRing = ringFor(args.openMethod, active)
      let focusInside = node.contains(active)
      let lastFocused: HTMLElement | null = focusInside
        ? active as HTMLElement
        : null
      // The element inside an open shadow root, not its host, since a popup
      // there records its blocked return from that element.
      const beforeOf = (focused: Element | null): HTMLElement | null => {
        const inner = deepest(focused)
        return isHTMLElement(inner) && !node.contains(focused) ? inner : null
      }
      let before = focusInside ? null : beforeOf(active)
      // Collect until the next frame because a menubar may restore focus in a
      // later microtask. Stop on reopen to exclude stale targets, and on disposal
      // because a removed iframe may never run the frame callback.
      let returns: BlockedReturns | undefined
      const collectBlocked = () => {
        returns?.stop()
        returns = before === null ? undefined : collectBlockedReturns(before)
        if (returns !== undefined) frame(returns.stop)
      }
      collectBlocked()
      const visited: Array<HTMLElement> = []
      let moves = 0
      let handoff = false
      let added = new WeakSet<Node>()
      const record = (records: ReadonlyArray<MutationRecord>) => {
        for (const { addedNodes } of records) {
          for (const child of addedNodes) added.add(child)
        }
      }
      const page = new MutationObserver(record)
      const addedSince = (target: Node): boolean => {
        record(page.takeRecords())
        for (
          let at: Node | null = target;
          at !== null && at !== document.body;
          at = at.parentNode
        ) {
          if (added.has(at)) return true
        }
        return false
      }

      const focusFirst = (from: Element | null, visible?: boolean) => {
        const root = popup()
        if (from !== root && root.contains(from)) return
        if (!current.initialFocus) {
          // The page behind a modal is inert, so focus can't stay there.
          if (current.modal === true) return handOff(root, visible)
          const focused = focusedNow()
          if (focused === null || !node.contains(focused)) return
          if (
            isHTMLElement(from) && from !== document.body && from.isConnected
          ) handOff(from, visible)
          else (focused as HTMLElement).blur()
          return
        }
        const marked = Array.from(
          node.querySelectorAll<HTMLElement>("[autofocus]")
        ).find((element) => !inNested(node, element))
        if (
          marked === undefined && current.openMethod !== "touch" &&
          tabbables(node, root).some((element) => takes(element, visible))
        ) return
        handOff(marked ?? root, visible)
      }

      // iOS Safari scrolls the page under `overflow: hidden`, so a modal
      // cancels drags on the kit's layer, the backdrop or the viewport, but
      // not a pinch zoom.
      const onTouchMove = (event: TouchEvent) => {
        if (
          event.touches.length < 2 && !popup().contains(event.target as Node)
        ) event.preventDefault()
      }
      let release: (() => void) | undefined
      const hold = () => {
        release?.()
        release = undefined
        if (!current.open) return
        const modal = current.modal === true
        const held = holdLayer(node, order, {
          scroll: modal,
          touch: false,
          hide: [],
          mode: modal ? "inert" : current.modal === false ? "keep" : "hide"
        })
        if (modal) {
          node.addEventListener("touchmove", onTouchMove, { passive: false })
        }
        release = () => {
          held()
          node.removeEventListener("touchmove", onTouchMove)
        }
      }

      const onKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented || !current.open) return
        const target = event.target as Node | null
        if (event.key === "Escape") {
          if (!topmost("escape-key", event) || composing(event)) return
          if (target !== null && inOtherLayer(stack, node, target)) return
          event.preventDefault()
          send(DialogMessage.PressedEscape())
          return
        }
        if (
          event.key !== "Tab" || current.modal === false ||
          !topmost("focus", event)
        ) return
        const focused = focusedNow()
        if (
          focused !== null && focused !== document.body &&
          !node.contains(focused) &&
          (current.modal !== true || inOtherLayer(stack, node, focused))
        ) return
        const root = popup()
        const items = tabbables(node, root)
        const first = items[0]
        const last = items.at(-1)
        if (first === undefined || last === undefined) {
          event.preventDefault()
          handOff(root, true)
        } else if (
          !node.contains(focused) ||
          (event.shiftKey
            ? focused === first || focused === root
            : focused === last)
        ) {
          const to = event.shiftKey ? last : first
          if (takes(to, true)) return event.preventDefault()
          // Chromium can't focus a `<details>` without a summary from script,
          // only with Tab. Focus an adjacent stop and let the browser handle Tab.
          const stop = document.createElement("span")
          stop.tabIndex = -1
          to[event.shiftKey ? "after" : "before"](stop)
          stop.addEventListener("blur", () => stop.remove(), { once: true })
          if (!takes(stop)) {
            stop.remove()
            event.preventDefault()
          }
        }
      }

      const outside = (target: Node): boolean => {
        const root = popup()
        if (root.contains(target) || onTrigger(target)) return false
        if (current.modal === true) {
          return isElement(target) && target !== node &&
            target.closest(dialogPortal) === node &&
            (target.contains(root) ||
              target.getAttribute("role") === "presentation")
        }
        return node.contains(target) || inKept(target) || !addedSince(target)
      }
      const hasBackdrop = (): boolean =>
        node.querySelector(
          `[data-dialog-backdrop="${CSS.escape(args.popupId)}"]`
        ) !== null
      const touches = new Set<number>()
      let pressed: string | undefined
      let dismissing: number | undefined
      let ignored: Node | null = null
      const listens = (event: Event): boolean => current.open && current.dismissible && topmost("outside-press", event)
      // A touch dismisses on pointerdown, so the dialog's layer, backdrop or
      // viewport has left or stopped taking events before the tap's click,
      // which would land on the page behind it. When the tap landed directly
      // on the page, its click goes through, as a mouse's does.
      const swallowClick = (press: PointerEvent) =>
        onPressClick(document, press, (click, end) => {
          click.preventDefault()
          click.stopPropagation()
          end()
        })
      const onPointerDown = (event: PointerEvent) => {
        pressed = undefined
        const target = event.target as Node | null
        const out = target !== null && outside(target)
        ignored = target !== null && current.open && !out && !node.contains(target)
          ? target
          : null
        if (event.pointerType === "touch") touches.add(event.pointerId)
        if (
          !listens(event) || !event.isPrimary || event.button !== 0 ||
          touches.size > 1
        ) return
        if (
          !out || (event.pointerType !== "touch" && onScrollbar(target, event))
        ) return
        if (
          event.pointerType === "touch" ||
          (current.modal === "trap-focus" && !hasBackdrop())
        ) {
          if (event.pointerType === "touch" && node.contains(target)) {
            swallowClick(event)
          }
          dismissing = event.pointerId
          send(DialogMessage.PressedOutside({ pointerType: event.pointerType }))
        } else {
          pressed = event.pointerType
        }
      }
      const onPointerEnd = (event: PointerEvent) => {
        touches.delete(event.pointerId)
        if (event.pointerId === dismissing) dismissing = undefined
        ignored = null
        const target = event.target as Node | null
        if (
          event.type === "pointercancel" || target === null || !outside(target)
        ) pressed = undefined
      }
      const onClick = (event: MouseEvent) => {
        const pointerType = pressed
        pressed = undefined
        if (!listens(event)) return
        if (pointerType === undefined && event.detail !== 0) return
        const target = event.target as Node | null
        if (target === null || !outside(target)) return
        send(DialogMessage.PressedOutside({ pointerType: pointerType ?? "" }))
      }

      // A redirect in a `focus` handler can prevent the original element's
      // `focusin`, so count moves during `focus` instead.
      const onFocus = (event: FocusEvent) => {
        if (!showsIn(node, event.target as Node | null)) return
        if (handoff) handoff = false
        else moves++
      }
      // Ignore the browser's initial focus handoff, which runs synchronously
      // as the popover shows. Later focus moves still count.
      const onBeforeToggle = (event: ToggleEvent) => {
        if (event.newState !== "open") return
        handoff = true
        queueMicrotask(() => (handoff = false))
      }
      // Takes focus back from what `inert` misses, and reports whether it did.
      const reclaim = (target: Node | null): boolean => {
        if (!current.open || target === null || !blocked(node, target)) {
          return false
        }
        if (lastFocused === null || !takes(lastFocused)) handOff(popup())
        return true
      }
      // Moves between iframes send no event to the parent document.
      // Listen inside same-origin frames to reclaim focus before the next key.
      // Poll for cross-origin moves and to restore listeners after navigation.
      let polling = false
      const follow = () => {
        if (signal.aborted) return
        reclaim(focusedNow())
        // The document can't see into a closed root the dialog is in.
        let focused = activeOf(rootOf(node)) ?? activeOf(document)
        if (
          !current.open || current.modal !== true ||
          focused?.localName !== "iframe"
        ) return
        if (!polling) {
          polling = true
          frame(() => {
            polling = false
            follow()
          })
        }
        while (focused?.localName === "iframe") {
          // Null for another origin's document.
          const inner = (focused as HTMLIFrameElement).contentDocument
          if (inner === null) break
          inner.defaultView?.addEventListener("blur", onBlur, { signal })
          focused = activeOf(inner)
        }
      }
      const onBlur = () => queueMicrotask(follow)
      const onFocusIn = (event: FocusEvent) => {
        const target = event.target as Node | null
        if (reclaim(target)) return
        focusInside = target !== null && node.contains(target)
        if (focusInside) lastFocused = target as HTMLElement
        else if (isHTMLElement(target) && visited.push(target) > 20) {
          visited.shift()
        }
        if (
          focusInside || target === null || current.modal !== false ||
          !current.open || !showed
        ) return
        if (
          !topmost("focus-out", event) || inDialogAbove(stack, node, target) ||
          (ignored !== null && target.contains(ignored))
        ) return
        if (current.dismissible && !onTrigger(target)) {
          send(DialogMessage.FocusedOutside())
        }
      }

      const recover = () =>
        frame(() => {
          const focused = focusedNow()
          if (!current.open || !focusInside || lastFocused === null) return
          if (focused !== null && focused !== document.body) return
          if (
            lastFocused.isConnected && lastFocused.getClientRects().length > 0
          ) return
          handOff(popup())
        })
      // A shadow host taking focus from inside its root sends no `focusin`,
      // so reclaim focus on `focusout` too.
      const onFocusOut = (event: FocusEvent) => {
        if (event.relatedTarget === null) recover()
        else reclaim(event.relatedTarget as Node)
      }
      const observer = new MutationObserver(recover)

      const opening = (
        from: Element | null,
        ring: boolean | undefined,
        since = moves
      ) =>
        frame(() => {
          const moved = moves > since && showsIn(popup(), focusedNow())
          if (current.open && topmost("focus") && !moved) {
            focusFirst(from, ring)
          }
          const focused = focusedNow()
          focusInside = node.contains(focused)
          if (focusInside) lastFocused = focused as HTMLElement
          if (current.open && !current.started) {
            frame(() => send(DialogMessage.RenderedFirstFrame()))
          }
        })

      const parentsOf = () => stack.layers.filter((other) => other.node.contains(node))
      const restoreFocus = (
        parents: ReadonlyArray<typeof entry>,
        held: boolean,
        visible?: boolean
      ) => {
        const {
          closedByFocusOut,
          closedByOutsidePress,
          finalFocus,
          popupId
        } = current
        const focused = focusedNow() as HTMLElement | null
        const away = !held && focused !== null && focused !== document.body &&
          !node.contains(focused)
        // Focus in another layer stays there. Still inside this one, also in a
        // `Dismissal` layer mounted in the popup, it is this dialog's to return.
        if (
          focused !== null && !node.contains(focused) &&
          stack.layers.some((other) =>
            !other.escapeOnly && other.open() && other.node.contains(focused) &&
            !parents.includes(other)
          )
        ) return
        if (!finalFocus) {
          if (focusInside && node.contains(focused)) focused?.blur()
          return
        }
        const marked = closedByFocusOut || (closedByOutsidePress && away)
          ? null
          : byAttribute(rootOf(node), "data-final-focus", popupId)
        if (marked != null && focusable(marked)) return handOff(marked, visible)
        if (away) return
        // A popup item that opened this dialog couldn't return focus to its
        // trigger, because this dialog made the page inert first.
        const back = [trigger, before, ...returns?.backs ?? [], ...[...visited].reverse()].find((
          element
        ) => element != null && !node.contains(element) && focusable(element))
        handOff(back, visible)
      }
      const restore = (
        parents: ReadonlyArray<typeof entry>,
        ring?: boolean
      ) =>
        frame(() => {
          if (!current.open) restoreFocus(parents, false, ring)
        })
      const closing = () => {
        const parents = parentsOf()
        const press = dismissing
        const ring = ringFor(current.closeMethod, focusedNow())
        if (press === undefined) return restore(parents, ring)
        const done = new AbortController()
        const options = { capture: true, signal: done.signal }
        const end = (event: PointerEvent) => {
          if (event.pointerId !== press) return
          done.abort()
          restore(parents, ring)
        }
        document.addEventListener("pointerup", end, options)
        document.addEventListener("pointercancel", end, options)
      }

      const transition = settling(
        node,
        popup,
        frame,
        (open) => send(DialogMessage.FinishedTransition({ open }))
      )
      const onChange = (next: TrackDialogArgs) => {
        const previous = current
        current = next
        if (next.mounted && !previous.mounted) shows()
        if (next.open && next.triggerId !== previous.triggerId) {
          trigger = findTrigger() ?? trigger
        }
        // Focus left on the page moves in once the page turns inert.
        if (
          next.open && previous.open &&
          (next.initialFocus && !previous.initialFocus ||
            next.modal === true && previous.modal !== true &&
              !node.contains(focusedNow()))
        ) {
          const focused = focusedNow()
          opening(focused, ringFor(current.openMethod, focused))
        }
        if (next.open !== previous.open || next.modal !== previous.modal) hold()
        // A mode change with focus already in an iframe sends no new `blur`.
        if (next.modal !== previous.modal && node.contains(focusedNow())) {
          follow()
        }
        if (next.open !== previous.open) rewatch(stack)
        if (previous.open && !next.open) {
          pressed = undefined
          closing()
        } else if (!previous.open && next.open) {
          send(DialogMessage.ShowedPortal())
          page.takeRecords()
          added = new WeakSet()
          const focused = focusedNow()
          before = beforeOf(focused) ?? before
          collectBlocked()
          opening(focused, ringFor(current.openMethod, focused))
        }
        transition.follow(previous, next)
      }

      const controller = new AbortController()
      const { signal } = controller
      const composing = trackComposing(document, signal)
      let showed = false
      const shows = () => {
        if (showed || signal.aborted) return
        showed = true
        raiseAboveShown(node, signal)
        // Include focus moves made during mounting, before this call.
        opening(active, activeRing, 0)
      }

      return Effect.acquireRelease(
        Effect.sync(() => {
          join(stack, entry, signal)
          listenTrees(node, "keydown", onKeyDown, { signal })
          const captured = { capture: true, signal }
          listenTrees(node, "pointerdown", onPointerDown, captured)
          listenTrees(node, "pointerup", onPointerEnd, captured)
          listenTrees(node, "pointercancel", onPointerEnd, captured)
          listenTrees(node, "click", onClick, captured)
          listenTrees(node, "focus", onFocus, captured)
          listenTrees(node, "focusin", onFocusIn, captured)
          node.addEventListener("beforetoggle", onBeforeToggle, { signal })
          node.addEventListener("focusout", onFocusOut, { signal })
          document.defaultView?.addEventListener("blur", onBlur, { signal })
          if (document.body !== null) {
            page.observe(document.body, { subtree: true, childList: true })
          }
          observer.observe(node, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ["class", "style", "hidden"]
          })
          hold()
          if (current.mounted) shows()
          else send(DialogMessage.ShowedPortal())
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
            returns?.stop()
            observer.disconnect()
            page.disconnect()
            release?.()
            transition.cancel()
            if (current.open) {
              const parents = parentsOf()
              const held = focusInside
              const ring = ringFor(current.closeMethod, focusedNow())
              frame(() => restoreFocus(parents, held, ring))
            }
          })
      )
    })
)

const triggerAttrs = <B extends Attributed<B>>(
  builder: B,
  active: boolean,
  popupId: string | undefined
): B =>
  builder
    .attrs({
      type: "button",
      "aria-haspopup": "dialog",
      "aria-expanded": active ? "true" : "false",
      "aria-controls": active ? popupId : undefined,
      "data-popup-open": flag(active),
      "data-dialog-trigger": popupId
    })

/**
 * A press on a `DialogTrigger`: the trigger's `id`, if it has one, and how
 * the user pressed it.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface DialogTriggerPress {
  readonly triggerId: string | null
  readonly method: DialogInteraction
}

/**
 * A `<button>` builder: what `DialogTrigger` accepts as `element`, from the
 * caller's `h.button`, and what it returns.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type DialogTriggerElement<Msg, R = never> = Html.Element<
  Msg,
  R,
  Html.EventsOf<"button">,
  HTMLButtonElement,
  "button"
>

/**
 * The props of a `DialogTrigger`.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface DialogTriggerProps {
  /** Whether the dialog is open for this trigger. */
  readonly open: boolean
  /** The dialog's `id`, which `aria-controls` points at while it is open. */
  readonly popupId?: string | undefined
}

/**
 * A button that opens a dialog drawn somewhere else, such as in another
 * component. Call it with the caller's `h`, whether the dialog is open for
 * this trigger, the dialog's `id` as `popupId`, and what a press sends as
 * `onPress`, then chain the label.
 *
 * **Details**
 *
 * It sets the trigger's `aria-haspopup="dialog"`, `aria-expanded`,
 * `data-popup-open`, and `aria-controls` while the dialog is open, in
 * `forward`, so they win over the caller's. Give the dialog the same `id`
 * prop: the dialog then finds the trigger by its `aria-controls`, so a press
 * on it isn't a press outside, and focus goes back to it when the dialog
 * closes.
 *
 * `onPress` is a message, or a function of the press, which carries the
 * trigger's `id` and how the user pressed it. Store the method and pass it
 * as the dialog's `openMethod`, so an open by touch focuses the popup.
 *
 * Given `onPress`, a click handler of the caller's own, set on `element` or
 * chained after the call, throws at render: pass the message as `onPress`.
 *
 * @stability unstable
 * @category components
 * @since 4.2.0
 */
export const DialogTrigger = <Msg, R = never>(
  h: { readonly button: DialogTriggerElement<Msg> },
  options: {
    /** The caller's `h.button`, to stack a part on it. `h.button` when left out. */
    readonly element?: DialogTriggerElement<Msg, R> | undefined
    readonly props: DialogTriggerProps
    /** What a press sends, with a click, Space or Enter. */
    readonly onPress?:
      | NoInfer<Msg>
      | ((press: DialogTriggerPress) => NoInfer<Msg>)
      | undefined
  }
): DialogTriggerElement<Msg, R> => {
  const element: DialogTriggerElement<Msg, R> = options.element ?? h.button
  const { onPress } = options
  const { open, popupId } = options.props
  return element.forward((node) => {
    if (onPress !== undefined && node.handlers.click !== undefined) {
      throw new Error(
        "DialogTrigger: the element already handles click, which DialogTrigger would replace. Send the message from onPress"
      )
    }
    const button = triggerAttrs(node, open, popupId)
    if (onPress === undefined) return button
    if (typeof onPress !== "function") return button.on("click", onPress)
    const triggerId = idOf(node)
    const press = onPress as (press: DialogTriggerPress) => Msg
    return button.on(
      "click",
      ({ pointerType }) => press({ triggerId, method: methodOf(pointerType) })
    )
  })
}

/**
 * A headless dialog. Call it with the consumer's `h` and a `view` closure that
 * draws the trigger with `dialog.trigger` and the dialog with `dialog.portal` and the
 * parts inside it.
 *
 * **Details**
 *
 * The parts also return plain values for markup that depends on them:
 * `open`, `mounted` (the dialog shows, through its exit transition),
 * `transitionStatus`, `nested`, `nestedDialogs`, `triggerId`, the `id` of the
 * trigger the dialog is open for or last was, and `openMethod` and
 * `closeMethod`, how the user opened the open dialog and last closed it.
 * Draw `initialFocus` on a field only for some ways of opening by branching
 * on `dialog.openMethod`, which is `null` once the dialog closes.
 *
 * A trigger reports the `id` the consumer gave it in `RequestedOpen`: set it
 * on the builder before the part,
 * `dialog.trigger(h.button.attr("id", "edit-" + row.id))`. A trigger without
 * one gets a generated `id`. The dialog remembers the trigger that opened
 * it: only that one reports it open, and focus goes back to it. Pressing it
 * asks the dialog to close, and pressing another one while it is open asks
 * it to open for that one, which it then remembers.
 *
 * Each part's attributes win over the ones the consumer set on the builder
 * it passes in, including the ones a state leaves absent: on the trigger
 * `type`, `aria-haspopup`, `aria-expanded`, `aria-controls`, `data-popup-open`,
 * and `data-dialog-trigger`, which the dialog tells its triggers by; on the
 * portal `popover` (`hidden` with `topLayer: false`) and
 * `data-dialog-portal`, which the dialog tells its portal by; `role` on the
 * backdrop and the viewport; the data attributes on the backdrop (including
 * `data-dialog-backdrop`), viewport and popup; `id`, `role`, `aria-modal`,
 * `tabindex` and `inert` on the popup; `type` on the close part;
 * `autofocus` on `initialFocus`; and `data-final-focus`, which the dialog
 * finds the element by, on `finalFocus`.
 * The title and description keep an `id` the consumer gives them, and get a
 * generated one otherwise. The popup's `aria-labelledby` and `aria-describedby`
 * point at the title and description that are drawn, after the consumer's
 * own. Consumer inline styles override the portal's box defaults. The
 * backdrop's `user-select`, the closing backdrop's and viewport's
 * `pointer-events`, and the popup's `--nested-dialogs` are added after
 * consumer styles. A handler the consumer adds to a part runs after the
 * dialog's own.
 *
 * On a host that doesn't run mounts, such as `TestHost`, an open dialog
 * shows, so `HtmlPlay` finds it. Backdrop clicks request closure with reason
 * `outside-press` unless `disablePointerDismissal` is set. Escape and other
 * outside presses are not handled on these hosts. On the server, an open
 * dialog in place renders without `hidden`, and one in the top layer stays
 * hidden until the client's first commit. On both, the dialog stays at
 * `data-starting-style` and
 * closes without waiting for a transition.
 *
 * History restore saves nothing of it: after Back, forward or a reload it
 * starts from `init`.
 *
 * @stability unstable
 * @category components
 * @since 4.2.0
 */
export const Dialog = Html.component({
  name: "Dialog",
  props: DialogProps,
  model: DialogModel,
  message: DialogMessage,
  events: DialogEvents,
  shares: {
    value: ({ props }) => ({ open: props.open }),
    collects: {
      schema: Schema.Number,
      onChange: (counts) =>
        DialogMessage.ChangedNested({
          count: counts.reduce((sum, count) => sum + count, 0)
        })
    }
  },
  reads: {
    parent: {
      owner: "self",
      optional: true,
      report: (
        model,
        props
      ) => (props.open && props.nested !== false ? 1 + model.nestedOpen : 0)
    }
  },
  restore: false
}).make({
  init: () => ({
    mounted: false,
    started: false,
    nestedOpen: 0,
    trigger: null,
    reason: null,
    openMethod: null,
    closeMethod: null
  }),
  update: {
    ClickedTrigger: ($, { key, pointerType, triggerId }) => {
      const method = methodOf(pointerType)
      const active = $.props.triggerId ?? $.model.trigger
      if ($.props.open && (active === null || active === key)) {
        return dismiss($, "trigger-press", method)
      }
      return $.evolve({ trigger: key, reason: null, openMethod: method }).emit(
        DialogEvents.RequestedOpen({ triggerId })
      )
    },
    ClickedClose: ($, { pointerType }) => $.props.open ? dismiss($, "close-press", methodOf(pointerType)) : $.model,
    PressedEscape: ($) =>
      $.props.open && topmost($.model)
        ? dismiss($, "escape-key", "keyboard")
        : $.model,
    PressedOutside: ($, { pointerType }) =>
      $.props.open && topmost($.model) &&
        $.props.disablePointerDismissal !== true
        ? dismiss($, "outside-press", methodOf(pointerType))
        : $.model,
    CancelledCloseWatcher: ($) =>
      $.props.open && topmost($.model)
        ? dismiss($, "close-watcher", null)
        : $.model,
    FocusedOutside: ($) =>
      $.props.open && topmost($.model) && modalOf($.props) === false &&
        $.props.disablePointerDismissal !== true
        ? dismiss($, "focus-out", null)
        : $.model,
    ShowedPortal: ($) =>
      $.props.open
        ? $.evolve({ mounted: true, reason: null, closeMethod: null })
        : $.evolve({ mounted: true }),
    BlurredTrigger: ($) => $.props.open ? $.model : $.evolve({ openMethod: null }),
    RenderedFirstFrame: ($) => $.props.open ? $.evolve({ started: true }) : $.model,
    FinishedTransition: ($, { open }) => {
      if (open !== $.props.open) return $.model
      if (open) return $.emit(DialogEvents.Settled({ open }))
      return $.model.mounted && $.props.holdExit !== true
        ? $.evolve({ mounted: false, started: false, openMethod: null }).emit(
          DialogEvents.Settled({ open })
        )
        : $.model
    },
    ChangedNested: ($, { count }) => $.evolve({ nestedOpen: count })
  },
  parts: (p, model) => {
    const props = p.props
    const topLayer = props.topLayer !== false
    const modal = modalOf(props)
    const open = props.open
    const shown = open || model.mounted
    const transitionStatus: DialogTransitionStatus = statusOf(model, props)
    const nested = p.reads.parent !== undefined && props.nested !== false
    const nestedDialogs = model.nestedOpen
    const openMethod = open ? props.openMethod ?? model.openMethod : null
    const activeTrigger = props.triggerId ?? model.trigger
    const popupId = props.id ?? p.id("popup")
    let triggers = 0
    let titleId: string | undefined
    let descriptionId: string | undefined
    const states = <B extends Attributed<B>>(builder: B): B => transitionAttrs(builder, open, transitionStatus)
    const nesting = <B extends Attributed<B>>(builder: B): B =>
      states(builder)
        .attrs({
          "data-nested": flag(nested),
          "data-nested-dialog-open": flag(nestedDialogs > 0)
        })
    const passThrough = "pointer-events:none"

    const triggerPart = p.part(
      "button",
      (b, triggerId: string | null, key: string, disabled: boolean) => {
        const button = triggerAttrs(
          b.attr("id", key),
          open && (activeTrigger === null || activeTrigger === key),
          popupId
        )
        // A click can still reach a disabled button from an element inside it.
        return disabled
          ? button
          : button
            .on(
              "click",
              ({ pointerType }) => DialogMessage.ClickedTrigger({ triggerId, key, pointerType })
            )
            .on("blur", DialogMessage.BlurredTrigger())
      }
    )
    const trigger = View.wrapPart(
      triggerPart,
      <B extends View.PartTarget<"button">>(
        element: B
      ): ReturnType<B["attr"]> => {
        const id = idOf(element)
        return triggerPart(
          element,
          id,
          id ?? p.id("trigger", triggers++),
          attrOf(element, "disabled") !== undefined
        )
      }
    )

    const portalPart = p.part("div", (b) => {
      const dialog = layered(
        b.attr("data-dialog-portal", popupId),
        topLayer,
        shown
      )
        .forward((node) =>
          node.attr(
            "style",
            portalStyle(node.elementAttrs.style, topLayer, dialogBox)
          )
            .children(modal === true && (open ? blocker.open : blocker.closed))
        )
      if (!shown) return dialog
      return dialog.onMount(
        TrackDialog({
          modal,
          open,
          mounted: model.mounted,
          started: model.started,
          topmost: nestedDialogs === 0,
          dismissible: props.disablePointerDismissal !== true,
          initialFocus: props.initialFocus !== false,
          finalFocus: props.finalFocus !== false,
          openMethod,
          closeMethod: model.closeMethod,
          closedByFocusOut: model.reason === "focus-out",
          closedByOutsidePress: model.reason === "outside-press",
          triggerId: activeTrigger,
          holdExit: props.holdExit === true,
          popupId
        })
      )
    })
    const portal = View.wrapPart(
      portalPart,
      <B extends View.PartTarget<"div">>(
        element: B
      ): ReturnType<B["attr"]> | undefined => {
        const out = portalPart(element)
        return shown || props.keepMounted === true ? out : undefined
      }
    )

    const backdropPart = p.part("div", (b) => {
      const part = states(b)
        .attrs({ role: "presentation", "data-dialog-backdrop": popupId })
        .forward((node) =>
          node.attr(
            "style",
            withStyle(
              node.elementAttrs.style,
              open ? noSelect : noSelect + ";" + passThrough
            )
          )
        )
      // Avoid duplicate close requests: TrackDialog handles outside presses while mounted.
      return model.mounted ? part : part.on(
        "click",
        ({ pointerType }) => DialogMessage.PressedOutside({ pointerType })
      )
    })
    const backdrop = View.wrapPart(
      backdropPart,
      <B extends View.PartTarget<"div">>(
        element: B
      ): ReturnType<B["attr"]> | undefined => {
        const out = backdropPart(element)
        return nested && props.forceRenderBackdrop !== true ? undefined : out
      }
    )
    const viewport = p.part("div", (b) =>
      nesting(b)
        .attr("role", "presentation")
        .forward((node) =>
          open
            ? node
            : node.attr(
              "style",
              withStyle(node.elementAttrs.style, passThrough)
            )
        ))
    const popup = p.part("div", (b) => {
      const part = nesting(b)
        .attrs({
          id: popupId,
          role: "dialog",
          "aria-modal": modal === false ? undefined : "true",
          tabindex: "-1",
          inert: flag(!open)
        })
        .forward((node) =>
          node.attrs({
            style: withStyle(
              node.elementAttrs.style,
              `--nested-dialogs:${nestedDialogs}`
            ),
            "aria-labelledby": withTokens(
              node.elementAttrs["aria-labelledby"],
              titleId
            ),
            "aria-describedby": withTokens(
              node.elementAttrs["aria-describedby"],
              descriptionId
            )
          })
        )
      // Keeps a click inside from reaching a backdrop drawn around the popup.
      return model.mounted ? part : part.on("click", () => undefined)
    })

    const titlePart = p.part(
      ["h1", "h2", "h3", "h4", "h5", "h6"],
      (b, id: string) =>
        b.attr("id", id).forward((node) => {
          titleId = node.elementAttrs.id ?? id
          return node
        })
    )
    const title = View.wrapPart(
      titlePart,
      <B extends View.PartTarget<"h1" | "h2" | "h3" | "h4" | "h5" | "h6">>(
        element: B
      ): ReturnType<B["attr"]> => {
        titleId = idOf(element) ?? p.id("title")
        return titlePart(element, titleId)
      }
    )
    const descriptionPart = p.part(
      "p",
      (b, id: string) =>
        b.attr("id", id).forward((node) => {
          descriptionId = node.elementAttrs.id ?? id
          return node
        })
    )
    const description = View.wrapPart(
      descriptionPart,
      <B extends View.PartTarget<"p">>(element: B): ReturnType<B["attr"]> => {
        descriptionId = idOf(element) ?? p.id("description")
        return descriptionPart(element, descriptionId)
      }
    )
    const close = p.part(
      "button",
      (b) =>
        b.attr("type", "button").on(
          "click",
          ({ pointerType }) => DialogMessage.ClickedClose({ pointerType })
        )
    )
    const initialFocus = p.part((b) => b.attr("autofocus", props.initialFocus === false ? undefined : ""))
    const finalFocus = p.part((b) => b.attr("data-final-focus", popupId))
    return {
      open,
      mounted: shown,
      transitionStatus,
      nested,
      nestedDialogs,
      openMethod,
      closeMethod: model.closeMethod,
      triggerId: activeTrigger,
      trigger,
      portal,
      backdrop,
      viewport,
      popup,
      title,
      description,
      close,
      initialFocus,
      finalFocus
    }
  }
})
