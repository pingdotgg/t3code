import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as PubSub from "effect/PubSub"
import * as Queue from "effect/Queue"
import * as Semaphore from "effect/Semaphore"
import * as Socket from "effect/socket/Socket"
import * as Stream from "effect/Stream"
import * as BrowserHost from "effect/ui/html/BrowserHost"
import * as MessageLog from "effect/ui/MessageLog"
import type * as Inspector from "../Inspector.ts"
import * as Control from "./control.ts"
import * as History from "./history.ts"
import * as InspectorInternal from "./inspector.ts"
import { type Feed, mountOverlay, Pages, type Position } from "./overlay.ts"
import { fieldNames, isFailure, tagOf } from "./read.ts"
import * as Remote from "./remote.ts"
import * as Rules from "./rules.ts"
import { styles } from "./styles.ts"
import * as Tools from "./tools.ts"
import * as WebMcp from "./webmcp.ts"

export type { Position }

export interface WebMcpOptions {
  readonly dispatch?: boolean | undefined
}

const sizeKey = "@effect/ui-devtools/size"
const openKey = "@effect/ui-devtools/open"
const positionKey = "@effect/ui-devtools/position"
const recordingKey = "@effect/ui-devtools/recording"
const devToolsKey = Symbol.for("effect/ui/devtools")

const positions = new Set<string>([
  "TopLeft",
  "TopRight",
  "BottomLeft",
  "BottomRight"
])
const isPosition = (value: unknown): value is Position => typeof value === "string" && positions.has(value)

interface Attached {
  readonly messageLog: MessageLog.MessageLog
  readonly controllables: BrowserHost.Controllables
  readonly takeOver: () => void
}

export interface Options {
  readonly position?: Position | undefined
  readonly size?: number | undefined
  readonly exclude?: ReadonlyArray<string | Inspector.Exclusion> | undefined
  readonly server?: string | undefined
  readonly webMcp?: boolean | WebMcpOptions | undefined
  readonly fields?: ReadonlyArray<string> | undefined
  /** `false` mounts no overlay iframe. The log, roots, WebMCP and server stay. */
  readonly panel?: boolean | undefined
}

const corners: { readonly [P in Position]: string } = {
  TopLeft: "top:12px;left:12px",
  TopRight: "top:12px;right:12px",
  BottomLeft: "bottom:12px;left:12px",
  BottomRight: "bottom:12px;right:12px"
}

// Top-layer order, not z-index, determines whether a backdrop covers the inspector.
const raise = (element: HTMLElement) => {
  if (typeof element.showPopover !== "function") return
  if (element.matches(":popover-open")) element.hidePopover()
  element.showPopover()
}

const boxStyle = "position:fixed;z-index:2147483001;pointer-events:none;box-sizing:border-box;margin:0;padding:0;" +
  "overflow:visible;border:2px solid #3b82f6;border-radius:2px;background:rgb(59 130 246 / .15);"
const labelStyle = "position:absolute;left:-2px;white-space:nowrap;padding:1px 6px;border-radius:2px;" +
  "font:12px/18px ui-monospace,SFMono-Regular,Menlo,monospace;background:#3b82f6;color:#fff;"

const rectOf = (node: Node): DOMRect | undefined => {
  if (node.nodeType === Node.ELEMENT_NODE) {
    return (node as Element).getBoundingClientRect()
  }
  const range = node.ownerDocument?.createRange()
  range?.selectNode(node)
  return range?.getBoundingClientRect?.()
}

// One box over the page, in the top layer when it can be, so it shows above modal dialogs.
const makeHighlight = (document: Document) => {
  const box = document.createElement("div")
  box.setAttribute("data-effect-ui-devtools-highlight", "")
  box.setAttribute("popover", "manual")
  box.setAttribute("aria-hidden", "true")
  const label = box.appendChild(document.createElement("span"))
  const clear = () => box.remove()
  const show = (nodes: ReadonlyArray<Node>, text: string) => {
    let top = Infinity, left = Infinity, bottom = -Infinity, right = -Infinity
    for (const node of nodes) {
      const rect = rectOf(node)
      if (rect === undefined || (rect.width === 0 && rect.height === 0)) {
        continue
      }
      top = Math.min(top, rect.top)
      left = Math.min(left, rect.left)
      bottom = Math.max(bottom, rect.bottom)
      right = Math.max(right, rect.right)
    }
    if (top === Infinity) return clear()
    box.setAttribute(
      "style",
      boxStyle + "top:" + top + "px;left:" + left + "px;width:" +
        (right - left) + "px;height:" + (bottom - top) + "px"
    )
    label.setAttribute(
      "style",
      labelStyle + (top < 20 ? "top:100%" : "bottom:100%")
    )
    label.textContent = text
    if (box.isConnected) return
    document.body.appendChild(box)
    raise(box)
  }
  return { box, show, clear }
}

// Input the page must not see while picking: the press and release before the click too.
const pickBlocked = [
  "pointerdown",
  "pointerup",
  "mousedown",
  "mouseup",
  "dblclick",
  "contextmenu"
]

let explicit = 0

export const make = (options: Options): Layer.Layer<never> => makeInternal(options, false)

const makeInternal = (options: Options, auto: boolean): Layer.Layer<never> =>
  Layer.effectContext(
    Effect.gen(function*() {
      if (!auto) {
        explicit++
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            explicit--
          })
        )
        ;(globalThis as unknown as Record<symbol, Attached | undefined>)[
          devToolsKey
        ]?.takeOver()
      }
      const page = Control.fromPage()
      const server = options.server ??
        (typeof page.url === "string" ? page.url : undefined)
      const size = Math.max(
        1,
        options.size ?? (typeof page.size === "number" ? page.size : 1_000)
      )
      const fields = fieldNames(options.fields ?? page.fields)
      const modelContext = options.webMcp === false
        ? undefined
        : WebMcp.modelContext()
      const inspector = InspectorInternal.make({ size })
      const history = History.make(size)
      const wireHistory = modelContext && History.make(size)
      const roots = new Map<string, BrowserHost.Controllable>()
      let paused: {
        readonly root: BrowserHost.Controllable
        readonly at: Control.Paused
      } | undefined
      const picks = new Map<string, Control.Picked>()
      const lock = Semaphore.makeUnsafe(1)
      const origins = new Map<string, number>()
      const latest = new Map<string, number>()
      const { notify, until } = Tools.makeWaiters()
      let failures = 0
      const changes = yield* PubSub.sliding<void>(1)
      const states = yield* PubSub.sliding<void>(1)
      const changed = () => {
        PubSub.publishUnsafe(changes, undefined)
        PubSub.publishUnsafe(states, undefined)
      }
      const view = document.defaultView
      type Store = "localStorage" | "sessionStorage"
      const load = (key: string, store: Store = "localStorage"): unknown => {
        try {
          return JSON.parse(view?.[store].getItem(key) ?? "null")
        } catch {
          return null
        }
      }
      const save = (
        key: string,
        value: unknown,
        store: Store = "localStorage"
      ) => {
        try {
          view?.[store].setItem(key, JSON.stringify(value))
        } catch {
          return
        }
      }
      // Runtime choices override `exclude` for the tab.
      const choices = new Map<string, readonly [Control.Rule, boolean]>()
      const stopped = new Map<string, Control.Rule>()
      const choose = (rule: Control.Rule, recording: boolean) => {
        const key = Rules.keyOf(rule)
        choices.set(key, [rule, recording])
        if (recording) stopped.delete(key)
        else stopped.set(key, rule)
      }
      for (const rule of Rules.normalize(options.exclude)) {
        stopped.set(Rules.keyOf(rule), rule)
      }
      const saved = load(recordingKey, "sessionStorage")
      if (Control.isChoices(saved)) {
        for (const [rule, recording] of saved) {
          if (Rules.isRule(rule)) choose(rule, recording)
        }
      }
      let rules = Array.from(stopped.values())
      // A held props row still matches by its cause once that is evicted.
      const isStopped = (entry: Rules.Entry) =>
        rules.length > 0 &&
        Rules.excludes(
          rules,
          entry,
          (session, seq) => history.entry(session, seq) ?? history.cause(session, entry.seq)
        )
      const notRecording = () => rules
      const setRecording = (rule: Control.Rule, recording: boolean) => {
        choose(rule, recording)
        rules = Array.from(stopped.values())
        save(recordingKey, Array.from(choices.values()), "sessionStorage")
        changed()
      }
      const unpause: Effect.Effect<void> = Effect.suspend(() => {
        const was = paused
        if (was === undefined) return Effect.void
        return Effect.andThen(
          was.root.resume,
          Effect.sync(() => {
            if (paused !== was) return
            paused = undefined
            changed()
          })
        )
      })
      const resume = lock.withPermit(unpause)
      let raisePanel = () => {}
      const paint = (
        session: string,
        seq: number
      ): Effect.Effect<Control.Paused | undefined> =>
        lock.withPermit(Effect.uninterruptible(Effect.suspend(() => {
          const root = roots.get(session)
          const state = history.at(session, seq)
          if (root === undefined || state === undefined) return Effect.undefined
          return (paused === undefined || paused.root === root
            ? Effect.void
            : unpause).pipe(
              Effect.andThen(root.pause(state)),
              Effect.map((painted) => {
                const at = {
                  session,
                  seq,
                  fellBack: painted.fellBack,
                  fallbacks: painted.fallbacks,
                  skipped: painted.skipped
                }
                paused = { root, at }
                // Raise after the copy's covers open; their shadow-root toggle events cannot reach document.
                if (painted.topLayer) raisePanel()
                changed()
                return at
              })
            )
        })))
      const controllables: BrowserHost.Controllables = {
        register: (root) => {
          roots.set(root.session, root)
          PubSub.publishUnsafe(states, undefined)
          return () => {
            if (roots.get(root.session) === root) roots.delete(root.session)
            if (paused?.root === root) paused = undefined
            changed()
          }
        }
      }

      if (options.panel !== false) {
        const savedPosition = load(positionKey)
        let position: Position = isPosition(savedPosition)
          ? savedPosition
          : (options.position ?? "BottomRight")
        const highlight = makeHighlight(document)
        yield* Effect.addFinalizer(() => Effect.sync(highlight.clear))
        const owning = (target: EventTarget | null) => {
          if (!(target instanceof Node)) return undefined
          for (const root of roots.values()) {
            const found = BrowserHost.instanceAt(root, target)
            if (found !== undefined) return { root, found }
          }
          return undefined
        }
        const feed: Feed = {
          inspector,
          origin: (session) => origins.get(session),
          changes: Stream.fromPubSub(changes),
          paintable: (session, seq) => roots.has(session) && history.holds(session, seq),
          paused: () => paused?.at,
          failures: () => failures,
          open: load(openKey) === true,
          position: () => position,
          fields,
          notRecording,
          // The raw message's tag: an encoded one may be under another key.
          messageTag: (session, seq) => {
            const entry = history.entry(session, seq)
            return entry?._tag === "Update" ? tagOf(entry.message) : undefined
          },
          stopped: (session, seq) => {
            const entry = history.entry(session, seq)
            return entry !== undefined && isStopped(entry)
          },
          mounted: (session) => roots.has(session),
          pick: Stream.callback<Control.Picked | undefined>((queue) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                const controller = new AbortController()
                const options = { capture: true, signal: controller.signal }
                const stop = (event: Event) => {
                  event.preventDefault()
                  event.stopImmediatePropagation()
                }
                let over: EventTarget | null = null
                let owner: ReturnType<typeof owning>
                let x: number | undefined, y = 0
                const outline = (target: EventTarget | null) => {
                  if (target !== over) owner = owning(over = target)
                  if (owner === undefined) highlight.clear()
                  else highlight.show([target as Node], owner.found.path)
                }
                view?.addEventListener("pointermove", (event) => {
                  x = event.clientX
                  y = event.clientY
                  outline(event.target)
                }, options)
                // Scrolling moves the page under a still pointer, so outline what a click there would pick.
                view?.addEventListener(
                  "scroll",
                  () => {
                    if (x !== undefined) {
                      outline(document.elementFromPoint?.(x, y) ?? null)
                    }
                  },
                  options
                )
                for (const name of pickBlocked) {
                  view?.addEventListener(name, stop, options)
                }
                view?.addEventListener("click", (event) => {
                  stop(event)
                  const owner = owning(event.target)
                  if (owner === undefined) return
                  const picked = {
                    session: owner.root.session,
                    ...Remote.matchOf(event.target as Element, owner.found)
                  }
                  picks.set(picked.session, picked)
                  PubSub.publishUnsafe(states, undefined)
                  Queue.offerUnsafe(queue, picked)
                }, options)
                const escape = (event: KeyboardEvent) => {
                  if (event.key !== "Escape") return
                  stop(event)
                  Queue.offerUnsafe(queue, undefined)
                }
                // Focus is in the frame after clicking Pick, so Escape is heard there too.
                for (const target of [view, inner.defaultView]) {
                  target?.addEventListener("keydown", escape, options)
                }
                return controller
              }),
              (controller) =>
                Effect.sync(() => {
                  controller.abort()
                  highlight.clear()
                })
            )
          )
        }
        const pages = Pages.of({
          paint,
          resume,
          clear: (sessionId) =>
            Effect.sync(() => {
              const upTo = latest.get(sessionId)
              if (paused !== undefined || upTo === undefined) return
              inspector.sessions().find((session) => session.id === sessionId)
                ?.clear()
              history.clear(sessionId, upTo)
              wireHistory?.clear(sessionId, upTo)
              notify()
            }),
          setOpen: (open) => Effect.sync(() => save(openKey, open)),
          setRecording: (rule, recording) => Effect.sync(() => setRecording(rule, recording)),
          setPosition: (next) => Effect.sync(() => setPosition(next)),
          highlight: (session, instance) =>
            Effect.sync(() => {
              const root = paused === undefined ? roots.get(session) : undefined
              const found = instance === null
                ? undefined
                : root?.instance(instance)
              if (root === undefined || found === undefined) highlight.clear()
              else {highlight.show(
                  BrowserHost.nodesOf(root, found.instance),
                  found.path
                )}
            })
        })
        const frame = document.createElement("iframe")
        frame.setAttribute("data-effect-ui-devtools", "")
        frame.setAttribute("popover", "manual")
        frame.title = "Effect UI inspector"
        frame.setAttribute(
          "style",
          "position:fixed;inset:auto;" + corners[position] +
            ";z-index:2147483000;border:0;margin:0;padding:0;width:0;height:0;overflow:hidden;" +
            "background:transparent;color-scheme:light dark;min-width:0;min-height:0;max-width:none;max-height:none;" +
            "box-shadow:0 8px 28px light-dark(rgb(0 0 0 / .14), rgb(0 0 0 / .5))"
        )
        frame.srcdoc = "<!doctype html><html><head><meta charset=\"utf-8\"><style>" +
          styles +
          "</style></head><body><div id=\"root\"></div></body></html>"
        yield* Effect.addFinalizer(() => Effect.sync(() => frame.remove()))
        yield* Effect.callback<void>((resume) => {
          frame.addEventListener("load", () => resume(Effect.void), {
            once: true
          })
          document.body.appendChild(frame)
        })
        const inner = frame.contentDocument!
        const container = inner.getElementById("root")!

        const root = inner.documentElement
        raise(frame)
        raisePanel = () => {
          if (!frame.isConnected) return
          // Flush layout before raising the frame or Chromium can leave parts of the panel unclickable.
          root.getBoundingClientRect()
          raise(frame)
        }
        // Wait until opening finishes, and ignore inspector elements to avoid a raise loop between inspectors.
        // A toggle from a popover in an open shadow root, opened by a light-DOM source, reaches document retargeted to the host.
        const opened = (event: Event) => {
          if (
            (event.composedPath()[0] as Element).matches(
              ":popover-open:not([data-effect-ui-devtools],[data-effect-ui-devtools-highlight])"
            )
          ) raisePanel()
        }
        document.addEventListener("toggle", opened, true)
        yield* Effect.addFinalizer(() => Effect.sync(() => document.removeEventListener("toggle", opened, true)))
        const place = (next: Position) => {
          position = next
          frame.style.top = next.startsWith("Top") ? "12px" : "auto"
          frame.style.bottom = next.startsWith("Bottom") ? "12px" : "auto"
          frame.style.left = next.endsWith("Left") ? "12px" : "auto"
          frame.style.right = next.endsWith("Right") ? "12px" : "auto"
          root.setAttribute("data-position", next)
        }
        const setPosition = (next: Position) => {
          place(next)
          save(positionKey, next)
          changed()
        }
        place(position)
        const resize = (width: number, height: number) => {
          root.style.setProperty(
            "--panel-w",
            Math.max(480, Math.round(width)) + "px"
          )
          root.style.setProperty(
            "--panel-h",
            Math.max(300, Math.round(height)) + "px"
          )
        }
        const saved = load(sizeKey)
        if (
          Array.isArray(saved) && typeof saved[0] === "number" &&
          typeof saved[1] === "number"
        ) {
          resize(saved[0], saved[1])
        }
        let suppressClick = false
        inner.addEventListener("click", (event) => {
          if (!suppressClick) return
          suppressClick = false
          event.preventDefault()
          event.stopImmediatePropagation()
        }, true)
        const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max))
        container.addEventListener("pointerdown", (event) => {
          const target = event.target as Element
          const grip = target.closest<HTMLElement>(".grip")
          if (grip != null && event.button === 0) {
            const panel = grip.parentElement
            if (panel == null) return
            event.preventDefault()
            const grow = {
              x: position.endsWith("Right") ? -1 : 1,
              y: position.startsWith("Bottom") ? -1 : 1
            }
            const start = {
              x: event.screenX,
              y: event.screenY,
              rect: panel.getBoundingClientRect()
            }
            const move = (moved: PointerEvent) =>
              resize(
                start.rect.width + grow.x * (moved.screenX - start.x),
                start.rect.height + grow.y * (moved.screenY - start.y)
              )
            const end = () => {
              grip.removeEventListener("pointermove", move)
              const rect = panel.getBoundingClientRect()
              save(sizeKey, [rect.width, rect.height])
            }
            grip.setPointerCapture(event.pointerId)
            grip.addEventListener("pointermove", move)
            grip.addEventListener("lostpointercapture", end, { once: true })
            return
          }
          const launcher = target.closest<HTMLElement>(".launcher")
          if (launcher == null || event.button !== 0) return
          suppressClick = false
          const start = {
            x: event.screenX,
            y: event.screenY,
            rect: frame.getBoundingClientRect()
          }
          let dragging = false
          let left = start.rect.left
          let top = start.rect.top
          const move = (moved: PointerEvent) => {
            const dx = moved.screenX - start.x
            const dy = moved.screenY - start.y
            if (!dragging) {
              if (Math.hypot(dx, dy) < 6) return
              dragging = true
              root.setAttribute("data-dragging", "true")
            }
            const vw = view?.innerWidth ?? 0
            const vh = view?.innerHeight ?? 0
            left = clamp(start.rect.left + dx, 12, vw - start.rect.width - 12)
            top = clamp(start.rect.top + dy, 12, vh - start.rect.height - 12)
            frame.style.left = Math.round(left) + "px"
            frame.style.top = Math.round(top) + "px"
            frame.style.right = "auto"
            frame.style.bottom = "auto"
          }
          let done = false
          const finish = (cancelled: boolean) => {
            if (done) return
            done = true
            launcher.removeEventListener("pointermove", move)
            launcher.removeEventListener("pointerup", onUp)
            launcher.removeEventListener("pointercancel", onCancel)
            launcher.removeEventListener("lostpointercapture", onLost)
            if (!dragging) return
            root.removeAttribute("data-dragging")
            suppressClick = true
            setTimeout(() => {
              suppressClick = false
            }, 0)
            if (cancelled) {
              place(position)
              return
            }
            const vw = view?.innerWidth ?? 0
            const vh = view?.innerHeight ?? 0
            const vertical = top + start.rect.height / 2 < vh / 2
              ? "Top"
              : "Bottom"
            const horizontal = left + start.rect.width / 2 < vw / 2
              ? "Left"
              : "Right"
            setPosition((vertical + horizontal) as Position)
          }
          const onUp = () => finish(false)
          const onCancel = () => finish(true)
          const onLost = () => finish(false)
          launcher.setPointerCapture?.(event.pointerId)
          launcher.addEventListener("pointermove", move)
          launcher.addEventListener("pointerup", onUp)
          launcher.addEventListener("pointercancel", onCancel)
          launcher.addEventListener("lostpointercapture", onLost)
        })

        const viewport = () => {
          if (view === null) return
          root.style.setProperty("--vw", view.innerWidth + "px")
          root.style.setProperty("--vh", view.innerHeight + "px")
        }
        viewport()
        view?.addEventListener("resize", viewport)
        yield* Effect.addFinalizer(() => Effect.sync(() => view?.removeEventListener("resize", viewport)))
        const Observer = (frame.contentWindow as (Window & typeof globalThis) | null)
          ?.ResizeObserver
        if (Observer !== undefined) {
          const observer = new Observer(() => {
            const shape = container.firstElementChild?.firstElementChild
            frame.style.width = container.offsetWidth + "px"
            frame.style.height = container.offsetHeight + "px"
            frame.style.borderRadius = shape == null
              ? "0"
              : inner.defaultView!.getComputedStyle(shape).borderRadius
          })
          observer.observe(container)
          yield* Effect.addFinalizer(() => Effect.sync(() => observer.disconnect()))
        }

        yield* mountOverlay(container, feed, pages)
      }

      const encoded = yield* MessageLog.makeEncoded((batch) =>
        Effect.suspend(() => {
          for (const entry of batch) {
            if (!origins.has(entry.session)) {
              origins.set(entry.session, entry.at)
            }
            latest.set(entry.session, entry.seq)
            wireHistory?.record(entry)
          }
          inspector.ingest(batch)
          notify()
          return PubSub.publish(changes, undefined)
        })
      )
      const record = (entry: MessageLog.Entry) => {
        if (isFailure(entry)) failures++
        history.record(entry)
      }
      const logs = [{ enabled: true, record }, encoded]
      const controller = {
        roots,
        size,
        paused: () => paused?.at,
        paint,
        resume,
        notRecording,
        setRecording,
        picks: () => Array.from(picks.values())
      }
      if (server !== undefined) {
        const sent = yield* Layer.build(
          MessageLog.socket(Control.socketUrl(server, "/log"), { buffer: size })
        )
        logs.push(Context.get(sent, MessageLog.MessageLog))
        yield* Remote.connect(Control.socketUrl(server, "/control"), {
          ...controller,
          changes: states
        })
      }
      if (modelContext !== undefined && wireHistory !== undefined) {
        const handle = Remote.makeHandler(controller)
        const request: Tools.Page["request"] = (control) =>
          Effect.mapError(
            handle(control),
            (message) => ({ lost: false, message })
          )
        yield* WebMcp.register(modelContext, {
          options: {
            size,
            fields,
            dispatch: typeof options.webMcp === "object" &&
              options.webMcp.dispatch === true
          },
          inspector,
          history: wireHistory,
          meta: (session) => ({
            host: "browser",
            connected: roots.has(session)
          }),
          picked: (session) => picks.get(session),
          pageOf: (session) =>
            roots.has(session)
              ? {
                paused: paused?.at ?? null,
                notRecording: notRecording(),
                request
              }
              : undefined,
          until,
          within: 8_000
        })
      }
      const log = MessageLog.fanoutAll(logs)
      // The flag carries the choice to every reader, the server's copy too.
      const marked: MessageLog.MessageLog = {
        enabled: true,
        record: (entry) =>
          log.record(
            isStopped(entry)
              ? { ...entry, excluded: true } as MessageLog.Entry
              : entry
          )
      }
      return Context.make(MessageLog.MessageLog, marked)
        .pipe(
          Context.add(BrowserHost.Controllables, controllables)
        )
    }).pipe(Effect.provide(Socket.layerWebSocketConstructorGlobal))
  )

export const attach = (options: Options = {}): () => void => {
  if (explicit > 0) return () => {}
  const host = globalThis as unknown as Record<symbol, Attached | undefined>
  host[devToolsKey]?.takeOver()
  let active = true
  let targetLog: MessageLog.MessageLog | undefined
  let targetControllables: BrowserHost.Controllables | undefined
  const buffered: Array<MessageLog.Entry> = []
  const roots = new Set<BrowserHost.Controllable>()
  const unregisters = new Map<BrowserHost.Controllable, () => void>()
  let fiber: Fiber.Fiber<void, never> | undefined

  const takeOver = () => {
    if (!active) return
    active = false
    if (host[devToolsKey]?.takeOver === takeOver) delete host[devToolsKey]
    buffered.length = 0
    for (const unregister of unregisters.values()) unregister()
    unregisters.clear()
    roots.clear()
    if (fiber !== undefined) {
      const running = fiber
      fiber = undefined
      Effect.runFork(Fiber.interrupt(running))
    }
  }

  host[devToolsKey] = {
    messageLog: {
      enabled: true,
      record: (entry) => {
        if (!active) return
        if (targetLog !== undefined) targetLog.record(entry)
        else buffered.push(entry)
      }
    },
    controllables: {
      register: (root) => {
        if (!active) return () => {}
        if (targetControllables !== undefined) {
          return targetControllables.register(root)
        }
        roots.add(root)
        return () => {
          roots.delete(root)
          unregisters.get(root)?.()
          unregisters.delete(root)
        }
      }
    },
    takeOver
  }

  const bodyReady = document.body !== null
    ? Effect.void
    : Effect.callback<void>((resume) => {
      const done = () => resume(Effect.void)
      document.addEventListener("DOMContentLoaded", done, { once: true })
      return Effect.sync(() => document.removeEventListener("DOMContentLoaded", done))
    })

  fiber = Effect.gen(function*() {
    yield* bodyReady
    if (!active) return
    const ctx = yield* Layer.build(makeInternal(options, true))
    if (!active) return
    const realLog = Context.get(ctx, MessageLog.MessageLog)
    const realControllables = Context.get(ctx, BrowserHost.Controllables)
    targetLog = realLog
    targetControllables = realControllables
    for (const entry of buffered.splice(0)) realLog.record(entry)
    for (const root of roots) {
      unregisters.set(root, realControllables.register(root))
    }
    return yield* Effect.never
  }).pipe(Effect.scoped, Effect.runFork)

  return takeOver
}
