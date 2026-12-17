import * as Effect from "../../../Effect.ts"
import * as Queue from "../../../Queue.ts"
import type * as Scope from "../../../Scope.ts"
import * as Stream from "../../../Stream.ts"
import * as Mount from "../../Mount.ts"
import { composedParent, isElement } from "./dom.ts"

type Provider = { readonly direction: string } | undefined

export interface Directed {
  readonly reads: { readonly provider?: Provider }
}

export const isRtl = (node: Element): boolean =>
  node.ownerDocument.defaultView?.getComputedStyle(node).direction === "rtl"

export const provided = (provider: Provider): boolean | null =>
  provider === undefined ? null : provider.direction === "rtl"

// The nearest `DirectionProvider` takes precedence over CSS `direction`.
export const rightToLeft = (provider: Provider, css: boolean): boolean => provided(provider) ?? css

// One observer per document or shadow root for every watched element.
const watchers = new WeakMap<
  Node,
  {
    readonly observer: MutationObserver
    readonly reads: Map<Element, () => void>
  }
>()

const observeIn = (
  root: Node,
  Observer: typeof MutationObserver,
  node: Element,
  read: () => void,
  signal: AbortSignal
) => {
  let entry = watchers.get(root)
  if (entry === undefined) {
    const reads = new Map<Element, () => void>()
    // Every inline style written in the root lands here, so each
    // element walks up to the changed nodes instead of testing every record.
    const observer = new Observer((records) => {
      const changed = new Set<Node>()
      for (const record of records) changed.add(record.target)
      for (const [element, read] of reads) {
        for (
          let at: Node | null = element;
          at !== null;
          at = composedParent(at)
        ) {
          if (changed.has(at)) {
            read()
            break
          }
        }
      }
    })
    observer.observe(root, {
      subtree: true,
      attributeFilter: ["dir", "style", "class"]
    })
    entry = { observer, reads }
    watchers.set(root, entry)
  }
  const { observer, reads } = entry
  reads.set(node, read)
  signal.addEventListener("abort", () => {
    reads.delete(node)
    if (reads.size === 0) {
      observer.disconnect()
      watchers.delete(root)
    }
  })
}

// Watches the element's root and, through each shadow host, the roots
// above it.
const observe = (node: Element, read: () => void, signal: AbortSignal) => {
  const Observer = node.ownerDocument.defaultView?.MutationObserver
  if (Observer === undefined) return
  let root: Node = node.getRootNode()
  while (root.nodeType === 11 || root.nodeType === 9) {
    observeIn(root, Observer, node, read, signal)
    const host = (root as Partial<ShadowRoot>).host
    if (host === undefined) break
    root = host.getRootNode()
  }
}

interface Watch {
  readonly read: () => void
  readonly stop: () => void
}

// Sends the element's CSS `direction`, `true` for right-to-left, on start
// and whenever it changes: when `dir`, `style` or
// `class` changes on it or above it, and when focus enters, for a change
// a stylesheet alone made.
const watchDirection = (
  node: Element,
  send: (rtl: boolean) => void
): Watch => {
  const controller = new AbortController()
  // Sent even when left-to-right, so a remount replaces an earlier reading.
  let rtl = isRtl(node)
  send(rtl)
  const read = () => {
    const next = isRtl(node)
    if (next === rtl) return
    rtl = next
    send(rtl)
  }
  observe(node, read, controller.signal)
  node.addEventListener("focusin", read, { signal: controller.signal })
  return { read, stop: () => controller.abort() }
}

interface Css {
  readonly css: boolean
}

// Callers enable `css` when neither a provider nor a `dir` prop supplies direction.
// The returned function refreshes an active watcher before a pointer message.
export const watchDirectionWhile = (
  node: Element,
  args: Css,
  changes: Stream.Stream<Css>,
  send: (rtl: boolean) => void
): Effect.Effect<() => void, never, Scope.Scope> =>
  Effect.suspend(() => {
    let watch: Watch | undefined
    const toggle = (css: boolean) => {
      if (css === (watch !== undefined)) return
      watch?.stop()
      watch = css ? watchDirection(node, send) : undefined
    }
    toggle(args.css)
    const follow = Stream.runForEach(
      changes,
      (next) => Effect.sync(() => toggle(next.css))
    )
    return Effect.addFinalizer(() => Effect.sync(() => toggle(false))).pipe(
      Effect.andThen(Effect.forkScoped(follow)),
      Effect.as(() => watch?.read())
    )
  })

// Views omit this mount when a `DirectionProvider` supplies direction.
export const TrackDirection = Mount.makeStream(
  "TrackDirection",
  { args: {} },
  (node: unknown) =>
    Stream.callback<boolean>((queue) =>
      isElement(node)
        ? Effect.acquireRelease(
          Effect.sync(() => watchDirection(node, (rtl) => Queue.offerUnsafe(queue, rtl))),
          (watch) => Effect.sync(watch.stop)
        )
        : Effect.void
    )
)
