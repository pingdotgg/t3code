// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Mount, UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { TestGlobalEvents } from "effect/ui/html/testing"
import { Dialog, ToastProvider, ToastProviderProps } from "effect/ui/kit"
import { Locator, TestHost } from "effect/ui/testing"
import { holdExits, popovers, resizeObservers, retarget } from "./utils/document.ts"

// The first post is a loading toast; Complete turns it into a timed success.
const PosterMessage = UiSchema.TaggedEnum({
  ClickedPost: {},
  ClickedDrop: {},
  CompletedUpload: {}
})

const Poster = Html.component({
  name: "Poster",
  model: Schema.Number,
  message: PosterMessage
})
  .make({
    init: () => 0,
    update: {
      ClickedPost: ($) =>
        $.set($.model + 1).send(ToastProvider, {
          _tag: "RequestedAdd",
          toast: {
            id: "t" + ($.model + 1),
            title: "Toast",
            priority: $.model === 0 ? "high" : "low",
            type: $.model === 0 ? "loading" : "success"
          }
        }),
      CompletedUpload: ($) =>
        $.send(ToastProvider, {
          _tag: "RequestedUpdate",
          id: "t1",
          type: "success"
        }),
      ClickedDrop: ($) => $.send(ToastProvider, { _tag: "RequestedClose", id: "t" + $.model })
    },
    view: (h) =>
      h.div(
        h.button.attr("id", "post").on("click", PosterMessage.ClickedPost())
          .children("Post"),
        h.button.attr("id", "complete").on(
          "click",
          PosterMessage.CompletedUpload()
        )
          .children("Complete"),
        h.button.attr("id", "drop").on("click", PosterMessage.ClickedDrop())
          .children("Drop")
      )
  })

const PageMessage = UiSchema.TaggedEnum({ Dismissed: { id: Schema.String } })

const Page = Html.component({
  name: "Page",
  props: ToastProviderProps,
  model: Schema.String,
  message: PageMessage
}).make({
  init: () => "",
  update: {
    Dismissed: (_, { id }) => id
  },
  view: (h, dismissed) =>
    ToastProvider(h, {
      props: { limit: 2, ...h.props },
      onEmit: { Dismissed: ({ id }) => PageMessage.Dismissed({ id }) },
      view: (toastProvider) =>
        h.div(
          Poster(h, {}),
          h.output(dismissed),
          toastProvider.viewport(h.div).children(
            ...toastProvider.toasts.map((toast) =>
              toastProvider.root({ element: h.div.attr("id", toast.id), toast })
                .children(
                  toast.title,
                  toastProvider.close({
                    element: h.button.attr("id", "close-" + toast.id),
                    toast
                  }).children("Close")
                )
            )
          )
        )
    })
})

/** Lets the render flush and the mounts run. */
const tick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 30)))

const mountPage = Effect.fnUntraced(function*(
  timeout: number,
  { shadow, ...props }: ToastProviderProps & { readonly shadow?: boolean } = {}
) {
  yield* popovers
  const host = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement("div"))),
    (element) => Effect.sync(() => element.remove())
  )
  const container = shadow
    ? host.attachShadow({ mode: "closed" }).appendChild(
      document.createElement("div")
    )
    : host
  const root = yield* BrowserHost.mountEffect(Page, { ...props, timeout }, container)
  yield* tick
  return {
    root,
    host,
    byId: (id: string) => container.querySelector<HTMLElement>("#" + id),
    region: container.querySelector<HTMLElement>("[role=region]")!
  }
})

const press = (target: EventTarget, key: string) => {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    composed: true
  })
  target.dispatchEvent(event)
  return event.defaultPrevented
}

let time = 100
const pointer = (target: EventTarget, type: string, x: number, buttons = 1) => {
  time += 16
  const event = new PointerEvent(type, {
    clientX: x,
    clientY: 0,
    pointerId: 1,
    button: 0,
    buttons,
    pointerType: "touch",
    isPrimary: true,
    bubbles: true,
    cancelable: true,
    composed: true
  })
  Object.defineProperty(event, "timeStamp", { value: time })
  retarget(event, target as Node)
  target.dispatchEvent(event)
}

// Drags along x in even steps, 16ms apart, and holds the pointer down.
const drag = (target: Element, to: number, steps: number) => {
  pointer(target, "pointerdown", 0)
  for (let i = 1; i <= steps; i++) {
    pointer(target, "pointermove", to * i / steps)
  }
}

const release = (target: Element, x: number) => pointer(target, "pointerup", x, 0)

// Match WebKit: identify touch through pointerdown, not click.
const tap = (target: HTMLElement) => {
  pointer(target, "pointerdown", 0)
  pointer(target, "pointerup", 0, 0)
  target.click()
}

describe("ToastProvider", { concurrent: false }, () => {
  it.effect("a loading toast stays until completed, and hovering restarts the full dismissal timeout", () =>
    Effect.gen(function*() {
      const root = yield* TestHost.mount(Page, { timeout: 1000 })
      const fire = (id: string) => Locator.fire(root.get(Locator.attr("id", id)), "click")
      const dismissed = () => Locator.textOf(root.get(Locator.tag("output")))
      const wait = (millis: number) =>
        TestHost.settle.pipe(
          Effect.andThen(TestClock.adjust(`${millis} millis`)),
          Effect.andThen(TestHost.settle)
        )

      // The urgent region is there before the toast whose text it announces.
      const urgent = Locator.attr("aria-live", "assertive")
      assert.strictEqual(Locator.textOf(root.get(urgent)), "")
      fire("post")
      yield* wait(2000)
      assert.strictEqual(Locator.textOf(root.get(urgent)), "Toast")
      assert.strictEqual(dismissed(), "")
      fire("complete")
      yield* wait(999)
      const viewport = Locator.attr("role", "region")
      Locator.fire(root.get(viewport), "pointerenter")
      yield* wait(2000)
      assert.strictEqual(dismissed(), "")
      Locator.fire(root.get(viewport), "pointerleave")
      yield* wait(999)
      assert.strictEqual(dismissed(), "")
      yield* wait(1)
      assert.strictEqual(dismissed(), "t1")
    }).pipe(Effect.provide(TestHost.layer())))

  it.effect("the timers pause while the window doesn't have focus or the page is hidden, and restart in full when it's back", () =>
    Effect.gen(function*() {
      const root = yield* TestHost.mount(Page, { timeout: 1000 })
      const fire = (id: string) => Locator.fire(root.get(Locator.attr("id", id)), "click")
      const dismissed = () => Locator.textOf(root.get(Locator.tag("output")))
      const wait = (millis: number) =>
        TestHost.settle.pipe(
          Effect.andThen(TestClock.adjust(`${millis} millis`)),
          Effect.andThen(TestHost.settle)
        )

      fire("post")
      fire("complete")
      yield* wait(500)
      yield* TestGlobalEvents.fire("window", "blur")
      yield* wait(2000)
      assert.strictEqual(dismissed(), "")
      yield* TestGlobalEvents.fire("window", "focus")
      yield* wait(999)
      assert.strictEqual(dismissed(), "")
      yield* wait(1)
      assert.strictEqual(dismissed(), "t1")

      // Hidden without a blur, as a tab sent to the background.
      fire("post")
      yield* wait(500)
      yield* TestHost.setVisible(false)
      yield* wait(2000)
      assert.strictEqual(dismissed(), "t1")
      yield* TestHost.setVisible(true)
      yield* wait(999)
      assert.strictEqual(dismissed(), "t1")
      yield* wait(1)
      assert.strictEqual(dismissed(), "t2")
    }).pipe(
      Effect.provide(Layer.merge(TestHost.layer(), TestGlobalEvents.layer))
    ))

  it.effect("toasts and their Close stay exposed to screen readers, and only user dismissals are reported", () =>
    Effect.gen(function*() {
      const root = yield* TestHost.mount(Page, { timeout: 0 })
      const get = (id: string) => root.get(Locator.attr("id", id))
      const fire = (id: string, event: string) => Locator.fire(get(id), event)
      for (let i = 0; i < 3; i++) {
        fire("post", "click")
        yield* TestHost.settle
      }
      assert.strictEqual(get("t1").attrs?.inert, "")
      fire("drop", "click")
      yield* TestHost.settle
      assert.isUndefined(get("t1").attrs?.inert)
      assert.strictEqual(Locator.textOf(root.get(Locator.tag("output"))), "")
      // t1 is high priority: its alert copy is what announces it.
      assert.strictEqual(get("t1").attrs?.["aria-live"], "off")
      for (const id of ["t1", "close-t1", "t2", "close-t2"]) {
        assert.isUndefined(get(id).attrs?.["aria-hidden"])
      }
      fire("close-t2", "click")
      yield* TestHost.settle
      assert.strictEqual(Locator.textOf(root.get(Locator.tag("output"))), "t2")
    }).pipe(Effect.provide(TestHost.layer())))

  it.effect("F6 moves focus into the stack and back", () =>
    Effect.gen(function*() {
      const { byId, region } = yield* mountPage(0)
      const post = byId("post")!
      post.focus()

      // No toast: F6 is the page's.
      assert.isFalse(press(post, "F6"))
      post.click()
      post.click()
      yield* tick

      assert.isTrue(press(post, "F6"))
      assert.strictEqual(document.activeElement, region)
      assert.isTrue(press(region, "F6"))
      assert.strictEqual(document.activeElement, post)
    }))

  it.effect("focus that lands on a closing toast moves on in the direction it came from", () =>
    Effect.gen(function*() {
      yield* holdExits
      const { byId } = yield* mountPage(0)
      const post = byId("post")!
      post.click()
      post.click()
      post.click()
      yield* tick

      // Newest first: t3, t2, t1. An exit transition never ends.
      const t2 = byId("t2")!
      t2.focus()
      press(t2, "Escape")
      yield* tick
      assert.strictEqual(document.activeElement, byId("t1"))

      // Shift+Tab from t1 skips back over t2, Tab from the page forward.
      t2.focus()
      assert.strictEqual(document.activeElement, byId("t3"))
      post.focus()
      t2.focus()
      assert.strictEqual(document.activeElement, byId("t1"))

      // t1 closes while focused: back to t3. Tab from t3 into the closing
      // t1, with no toast after it, leaves the stack.
      const t1 = byId("t1")!
      press(t1, "Escape")
      yield* tick
      assert.strictEqual(document.activeElement, byId("t3"))
      t1.focus()
      assert.strictEqual(document.activeElement, post)

      // An exit inside a toast that shows isn't the toast's, even on a dialog.
      const nested = byId("t3")!.appendChild(document.createElement("div"))
      nested.setAttribute("role", "dialog")
      const inner = nested.appendChild(document.createElement("button"))
      inner.focus()
      nested.setAttribute("data-ending-style", "")
      yield* tick
      assert.strictEqual(document.activeElement, inner)
      post.focus()
      inner.focus()
      assert.strictEqual(document.activeElement, inner)
    }))

  it.effect("F6 then Escape moves focus into the stack and back inside a closed shadow root", () =>
    Effect.gen(function*() {
      const { byId, region } = yield* mountPage(0, { shadow: true })
      const post = byId("post")!
      post.focus()
      post.click()
      yield* tick
      const shadow = region.getRootNode() as ShadowRoot

      assert.isTrue(press(post, "F6"))
      assert.strictEqual(shadow.activeElement, region)
      assert.isTrue(press(region, "Escape"))
      assert.strictEqual(shadow.activeElement, post)
    }))

  it.effect("a closing toast leaves despite an infinite animation on its root, or a cancelled one while its host is detached", () =>
    Effect.gen(function*() {
      const animation = (endTime: number, finished: Promise<void>) =>
        ({
          effect: { getComputedTiming: () => ({ endTime }) },
          finished
        }) as unknown as Animation
      let cancel = () => {}
      const spinning = animation(Infinity, new Promise(() => {}))
      let animations = [
        spinning,
        animation(
          200,
          new Promise((_, reject) => {
            cancel = () => reject(new DOMException("", "AbortError"))
          })
        )
      ]
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const original = Element.prototype.getAnimations
          Element.prototype.getAnimations = function(this: Element) {
            return this.hasAttribute("data-ending-style") ? animations : []
          }
          return original
        }),
        (original) => Effect.sync(() => (Element.prototype.getAnimations = original))
      )
      const { byId, host } = yield* mountPage(0)
      byId("post")!.click()
      yield* tick
      byId("drop")!.click()
      yield* tick
      host.remove()
      animations = [spinning]
      cancel()
      yield* tick
      document.body.appendChild(host)
      yield* tick
      assert.isNull(byId("t1"))
    }))

  // Measuring writes `height: auto`, which would cut a consumer's height
  // transition short on every frame of it.
  it.effect("a resize that keeps the width doesn't measure the toast again, and one that changes it does", () =>
    Effect.gen(function*() {
      const { resize } = yield* resizeObservers
      const { byId } = yield* mountPage(0)
      byId("post")!.click()
      yield* tick
      const t1 = byId("t1")!
      let offsetHeight = 40
      Object.defineProperty(t1, "offsetHeight", { get: () => offsetHeight })
      const height = () => t1.style.getPropertyValue("--toast-height")
      resize(100)
      yield* tick
      assert.strictEqual(height(), "40px")
      offsetHeight = 80
      resize(100)
      yield* tick
      assert.strictEqual(height(), "40px")
      resize(200)
      yield* tick
      assert.strictEqual(height(), "80px")
    }))

  it.effect("closing the last focused toast never leaves focus on the empty stack, so later toasts time out", () =>
    Effect.gen(function*() {
      const { byId, region } = yield* mountPage(200)
      const post = byId("post")!

      // Tab from the button into the only toast, then Escape: focus goes back.
      post.focus()
      post.click()
      yield* tick
      byId("t1")!.focus()
      press(byId("t1")!, "Escape")
      yield* tick
      assert.strictEqual(document.activeElement, post)

      // Focus that came from nowhere leaves the stack for the page.
      post.blur()
      post.click()
      yield* tick
      byId("t2")!.focus()
      press(byId("t2")!, "Escape")
      yield* tick
      assert.strictEqual(document.activeElement, document.body)

      // F6 focuses the viewport itself, then the app closes the only toast.
      post.focus()
      post.click()
      yield* tick
      press(post, "F6")
      assert.strictEqual(document.activeElement, region)
      yield* TestClock.adjust("200 millis")
      yield* tick
      assert.isNotNull(byId("t3"))
      byId("drop")!.click()
      yield* tick
      assert.strictEqual(document.activeElement, post)

      // A toast the app posts afterwards closes on its own.
      post.click()
      yield* tick
      assert.isNotNull(byId("t4"))
      yield* TestClock.adjust("200 millis")
      yield* tick
      assert.isNull(byId("t4"))
    }))

  it.effect("a tap neither pauses the timers nor resumes them under the mouse", () =>
    Effect.gen(function*() {
      const { byId, region } = yield* mountPage(200)
      byId("post")!.click()
      byId("complete")!.click()
      yield* tick
      // A tap's pointer events pair up, but its compatibility mouseenter has
      // no mouseleave until the next tap lands elsewhere.
      for (const type of ["pointerenter", "pointerleave"]) {
        region.dispatchEvent(new PointerEvent(type, { pointerType: "touch" }))
      }
      region.dispatchEvent(new MouseEvent("mouseenter"))
      yield* tick
      yield* TestClock.adjust("200 millis")
      yield* tick
      assert.isNull(byId("t1"))

      // A tap beside the stack doesn't end the mouse's hover; the mouse
      // moving over the page does, even with no pointerleave.
      byId("post")!.click()
      region.dispatchEvent(
        new PointerEvent("pointerenter", { pointerType: "mouse" })
      )
      yield* tick
      document.body.dispatchEvent(
        new PointerEvent("pointerover", { bubbles: true, pointerType: "touch" })
      )
      document.body.dispatchEvent(
        new MouseEvent("mouseover", { bubbles: true })
      )
      yield* tick
      yield* TestClock.adjust("200 millis")
      yield* tick
      assert.isNotNull(byId("t2"))
      document.body.dispatchEvent(
        new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })
      )
      yield* tick
      yield* TestClock.adjust("200 millis")
      yield* tick
      assert.isNull(byId("t2"))
    }))

  it.effect("a tap on a toast holds a stack of two or more open and paused until a touch outside, one toast left or a lower limit", () =>
    Effect.gen(function*() {
      const { byId, region, root } = yield* mountPage(200)
      const expanded = () => region.hasAttribute("data-expanded")
      const wait = TestClock.adjust("200 millis").pipe(Effect.andThen(tick))
      const post = byId("post")!
      post.click()
      byId("complete")!.click()
      post.click()
      yield* tick

      // Emulate browser retargeting across a shadow root; happy-dom keeps
      // the button as event.target.
      const custom = byId("t2")!.appendChild(document.createElement("div"))
      const action = custom.attachShadow({ mode: "open" }).appendChild(document.createElement("button"))
      let acted = 0
      action.addEventListener("click", () => acted++)
      pointer(action, "pointerdown", 0)
      const click = new MouseEvent("click", { bubbles: true, composed: true })
      Object.defineProperty(click, "target", {
        get: () => (click.currentTarget as Node | null)?.getRootNode?.() instanceof ShadowRoot ? action : custom
      })
      action.dispatchEvent(click)
      custom.remove()
      yield* tick
      assert.strictEqual(acted, 1)
      assert.isFalse(expanded())

      tap(byId("t2")!)
      yield* tick
      assert.isTrue(expanded())
      yield* wait
      assert.isNotNull(byId("t1"))
      pointer(document.body, "pointerdown", 0)
      yield* tick
      assert.isFalse(expanded())
      yield* wait
      assert.isNull(byId("t1"))

      // A closing toast doesn't count, even before its exit ends.
      yield* holdExits
      post.click()
      post.click()
      yield* tick
      tap(byId("t4")!)
      yield* tick
      assert.isTrue(expanded())
      tap(byId("close-t4")!)
      yield* tick
      assert.isFalse(expanded())

      post.click()
      yield* tick
      tap(byId("t5")!)
      yield* tick
      assert.isTrue(expanded())
      root.setProps({ timeout: 200, limit: 1 })
      yield* tick
      assert.isFalse(expanded())
      yield* wait
      assert.isTrue(byId("t5")!.hasAttribute("data-ending-style"))
    }))

  it.effect("a swipe that snaps back isn't a tap, and a press in a closed shadow root's stack stays inside", () =>
    Effect.gen(function*() {
      const { byId, host, region } = yield* mountPage(200, {
        shadow: true,
        swipeDirections: ["right"]
      })
      const expanded = () => region.hasAttribute("data-expanded")
      byId("post")!.click()
      byId("complete")!.click()
      byId("post")!.click()
      yield* tick
      // Inject a click after a short swipe to verify it cannot expand the stack.
      const t2 = byId("t2")!
      drag(t2, 7, 1)
      release(t2, 7)
      t2.click()
      yield* tick
      assert.isFalse(expanded())

      tap(t2)
      yield* tick
      assert.isTrue(expanded())
      // Outside a closed shadow root, a browser shows the host as the target
      // and leaves the shadow tree out of the path. happy-dom doesn't.
      const t1 = byId("t1")!
      const down = new PointerEvent("pointerdown", {
        pointerType: "touch",
        bubbles: true,
        composed: true
      })
      const inside = () => (down.currentTarget as Node | null)?.getRootNode?.() instanceof ShadowRoot
      Object.defineProperties(down, {
        target: { get: () => inside() ? t1 : host },
        composedPath: {
          value: () => {
            const path = Event.prototype.composedPath.call(down)
            return inside() ? path : path.slice(path.indexOf(host))
          }
        }
      })
      t1.dispatchEvent(down)
      yield* tick
      assert.isTrue(expanded())
    }))

  it.effect("a drag writes its movement and pauses the timers, and a release at 40px or 0.5px/ms in an allowed direction dismisses", () =>
    Effect.gen(function*() {
      yield* holdExits
      const { byId } = yield* mountPage(200, { swipeDirections: ["right"] })
      const dismissed = () => document.querySelector("output")!.textContent
      const post = byId("post")!
      post.click()
      yield* tick
      const t1 = byId("t1")!
      assert.strictEqual(t1.style.getPropertyValue("touch-action"), "pan-y")

      // 30px, slowly: too short and too slow. The drag shows on the root.
      drag(t1, 30, 20)
      yield* tick
      assert.strictEqual(
        t1.style.getPropertyValue("--toast-swipe-movement-x"),
        "30px"
      )
      assert.strictEqual(t1.style.getPropertyValue("transition"), "none")
      assert.strictEqual(t1.getAttribute("data-swiping"), "")
      release(t1, 30)
      yield* tick
      assert.isNull(t1.getAttribute("data-swiping"))
      assert.strictEqual(t1.style.getPropertyValue("transition"), "")
      assert.strictEqual(dismissed(), "")

      // Far enough, but from a button, against the allowed direction, or
      // cancelled.
      const close = byId("close-t1")!
      drag(close, 60, 20)
      release(close, 60)
      const shadow = t1.appendChild(document.createElement("div"))
        .attachShadow({ mode: "open" })
      const shadowed = shadow.appendChild(document.createElement("button"))
      drag(shadowed, 60, 20)
      release(shadowed, 60)
      drag(t1, -60, 20)
      release(t1, -60)
      drag(t1, 60, 20)
      pointer(t1, "pointercancel", 60, 0)
      yield* tick
      assert.strictEqual(dismissed(), "")
      assert.isNull(t1.getAttribute("data-swiping"))
      assert.strictEqual(
        t1.style.getPropertyValue("--toast-swipe-movement-x"),
        ""
      )
      // An ignored ancestor outside the toast must not block its swipe.
      const text = shadow.appendChild(document.createElement("span"))
      t1.parentElement!.setAttribute("data-swipe-ignore", "")
      drag(text, 30, 20)
      yield* tick
      assert.strictEqual(t1.getAttribute("data-swiping"), "")
      release(text, 30)
      t1.parentElement!.removeAttribute("data-swipe-ignore")

      // A 30px flick after a pause: the speed is the release's.
      pointer(t1, "pointerdown", 0)
      time += 300
      pointer(t1, "pointermove", 15)
      pointer(t1, "pointermove", 30)
      release(t1, 30)
      yield* tick
      assert.strictEqual(dismissed(), "t1")
      assert.strictEqual(t1.getAttribute("data-swipe-direction"), "right")

      // 20px, held past the timeout, then a slow release at 55px.
      post.click()
      yield* tick
      const t2 = byId("t2")!
      drag(t2, 20, 20)
      yield* tick
      yield* TestClock.adjust("200 millis")
      yield* tick
      assert.strictEqual(dismissed(), "t1")
      time += 300
      release(t2, 55)
      yield* tick
      assert.strictEqual(dismissed(), "t2")
    }))

  it.effect("swipeDistance and swipeVelocity override the dismissal thresholds", () =>
    Effect.gen(function*() {
      const { byId } = yield* mountPage(0, {
        swipeDirections: ["right"],
        swipeDistance: 45,
        swipeVelocity: 0.11
      })
      const dismissed = () => document.querySelector("output")!.textContent
      const post = byId("post")!
      post.click()
      yield* tick
      const t1 = byId("t1")!

      // 0.0625px/ms: below both thresholds.
      drag(t1, 42, 42)
      release(t1, 42)
      yield* tick
      assert.strictEqual(dismissed(), "")

      // 0.15625px/ms: exceeds the speed threshold alone.
      drag(t1, 20, 8)
      release(t1, 20)
      yield* tick
      assert.strictEqual(dismissed(), "t1")

      // 0.0625px/ms: reaches the distance threshold alone.
      post.click()
      yield* tick
      const t2 = byId("t2")!
      drag(t2, 45, 45)
      release(t2, 45)
      yield* tick
      assert.strictEqual(dismissed(), "t2")
    }))
})

const AboveMessage = UiSchema.TaggedEnum({
  Opened: {},
  Replaced: {},
  Transitioned: {}
})
// Starts beside the replaced portal's TrackDialog and holds that flush's
// commit in a view transition.
const Transition = Mount.make(
  "Transition",
  { args: {}, beforeCommit: true },
  () => Effect.succeed(AboveMessage.Transitioned())
)
const Above = Html.component({
  name: "Above",
  model: Schema.Struct({
    state: Schema.Literals(["closed", "open", "replaced"]),
    transitioned: Schema.Boolean
  }),
  message: AboveMessage
}).make({
  init: () => ({ state: "closed" as const, transitioned: false }),
  update: {
    Opened: ($) => $.evolve({ state: "open" }),
    Replaced: ($) => $.evolve({ state: "replaced" }),
    Transitioned: ($) => $.evolve({ transitioned: true }).viewTransition(["replace"])
  },
  view: (h, { state, transitioned }) =>
    ToastProvider(h, {
      view: (toastProvider) =>
        h.div(
          h.button.attr("id", "open").on("click", AboveMessage.Opened())
            .children("Open"),
          h.button.attr("id", "replace").on("click", AboveMessage.Replaced())
            .children("Replace"),
          toastProvider.viewport(h.div.attr("id", "toasts")),
          state === "replaced" && !transitioned
            ? h.span.onMount(Transition())
            : null,
          Dialog(h, {
            props: { open: state !== "closed" },
            view: (dialog) => {
              const portal = dialog.portal(h.div)?.children(
                dialog.popup(h.div)
              )
              return state === "replaced" ? h.section(portal) : h.div(portal)
            }
          })
        )
    })
})

describe("ToastProvider above a dialog", { concurrent: false }, () => {
  it.effect("the viewport is a popover, shown again after a dialog opens", () =>
    Effect.gen(function*() {
      yield* popovers
      const transitions: Array<() => void> = []
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          ;(document as any).startViewTransition = (update: () => void) => {
            transitions.push(update)
            const done = Promise.resolve()
            return {
              ready: done,
              finished: done,
              updateCallbackDone: done,
              skipTransition: () => {}
            }
          }
        }),
        () => Effect.sync(() => delete (document as any).startViewTransition)
      )
      const shown: Array<string> = []
      const proto = window.HTMLElement.prototype as any
      const show = proto.showPopover
      proto.showPopover = function(this: HTMLElement) {
        shown.push(this.hasAttribute("data-dialog-portal") ? "portal" : this.id)
        return show.call(this)
      }
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (element) => Effect.sync(() => element.remove())
      )
      yield* BrowserHost.mountEffect(Above, {}, container)
      yield* tick
      const viewport = container.querySelector<HTMLElement>("#toasts")!
      assert.strictEqual(viewport.getAttribute("popover"), "manual")
      assert.isTrue(viewport.matches(":popover-open"))
      shown.length = 0
      container.querySelector<HTMLElement>("#open")!.click()
      yield* tick
      assert.deepStrictEqual(shown, ["portal", "toasts"])
      shown.length = 0
      // The new portal shows only once the held transition runs its update.
      container.querySelector<HTMLElement>("#replace")!.click()
      yield* tick
      assert.deepStrictEqual(shown, [])
      transitions.shift()!()
      yield* tick
      assert.deepStrictEqual(shown, ["portal", "toasts"])
    }))
})
