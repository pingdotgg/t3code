import {
  checkContent,
  checkDeclarer,
  checkFallback,
  checkKeys,
  checkPaths,
  checkPlaced,
  checkRemounts,
  checkShown,
  dev,
  lostIn,
  noteCleared,
  noteMounted
} from "#ui/dev"
import * as Cause from "../../Cause.ts"
import * as Context from "../../Context.ts"
import * as Effect from "../../Effect.ts"
import type * as Fiber from "../../Fiber.ts"
import * as AsyncResult from "../../reactivity/AsyncResult.ts"
import { TypeId as FeatureId } from "../Feature.ts"
import type * as MessageLog from "../MessageLog.ts"
import type * as Renderer from "../Renderer.ts"
import * as View from "../View.ts"
import { propsEqual } from "./equal.ts"
import { withScheduler } from "./fork.ts"
import { segmentOf, slotSegment } from "./paths.ts"

/** @internal */
export interface Host<N = any> {
  readonly hold?:
    | ((
      owner: Instance,
      rec: Rec,
      slot: string | undefined,
      // May be a lazy component that hasn't loaded.
      component: Runnable
    ) => boolean)
    | undefined
  readonly createElement: (
    tag: string,
    props: Readonly<Record<string, unknown>>,
    parent?: N | undefined
  ) => N
  readonly createText: (text: string) => N
  readonly setText: (node: N, text: string) => void
  readonly setAttr: (
    node: N,
    name: string,
    value: string | undefined,
    previous?: string | undefined
  ) => void
  readonly normalizeAttrs?:
    | ((
      node: N,
      attrs: Readonly<Record<string, string>>
    ) => Readonly<Record<string, string>>)
    | undefined
  readonly setProp: (node: N, name: string, value: unknown) => void
  readonly made?: ((node: N, inst: Instance) => void) | undefined
  readonly form?: ((node: N) => void) | undefined
  readonly setEvents: (node: N, record: Rec, first: boolean) => void
  readonly insert: (parent: N, node: N, before: N | null) => void
  readonly remove: (parent: N, node: N) => void
  readonly clear?: ((parent: N) => void) | undefined
  readonly parentOf: (node: N) => N
  readonly nextOf: (node: N) => N | null
  readonly commit?: (() => void) | undefined
  readonly unmounting?:
    | ((container: N, nodes: ReadonlyArray<N>) => void)
    | undefined
  readonly controlled?: ReadonlySet<string> | undefined
  readonly runsMounts?: Renderer.Host<N>["runsMounts"] | undefined
  readonly head?: ((head: unknown) => void) | undefined
  readonly visible?: ((node: N) => boolean) | undefined
  readonly fits?: ((parent: N, node: N) => boolean) | undefined
  readonly transitions?: ((tree: Tree) => Transitions) | undefined
  readonly server?: Server | undefined
  readonly inert?: boolean | undefined
  readonly skipped?: ((path: string) => void) | undefined
}

/** @internal */
export interface Server {
  readonly drop: (
    inst: Instance,
    name: string,
    issued: Issued | undefined
  ) => void
  readonly defer: (inst: Instance) => void
  readonly report: (problem: any) => void
}

/** @internal */
export interface Transitions {
  readonly request: (types: ReadonlyArray<string>) => void
  readonly still: (on: boolean) => void
  readonly waits: (inst: Instance) => boolean
  readonly wait: (f: () => void) => void
  readonly hold: () => boolean
  readonly settle: () => void
}

/** @internal */
export interface Attachable {
  readonly "~attach": (rec: Rec) => void
  readonly "~detach": (rec: Rec) => void
}

/** @internal */
export interface Runnable {
  readonly definition: { readonly name: string }
  readonly init: (props: any) => Next
  readonly update: (
    model: any,
    message: never,
    props: any,
    results?: unknown,
    shared?: unknown,
    collected?: ReadonlyArray<unknown>
  ) => Next | undefined
  readonly view: Function
  readonly layer?: unknown
  readonly boot?: ((inst: Instance) => void) | undefined
  readonly "~sync"?:
    | ((inst: Instance, next?: Next, seq?: number | undefined | void) => void)
    | undefined
  readonly "~content"?: Function | undefined
  readonly "~owned"?:
    | ((inst: Instance, view: View.Element<any, any>) => View.Element<any, any>)
    | undefined
  readonly "~first"?: ((inst: Instance) => void) | undefined
  readonly "~render"?: ((inst: Instance) => void) | undefined
  /** Set when the component declares `children`: evaluates them and binds the result. */
  readonly "~bound"?: ((inst: Instance) => void) | undefined
  // The loaded component; `undefined` while loading, `null` when the host holds the child.
  readonly "~load"?:
    | ((
      owner: Instance,
      rec: Rec,
      at: string | undefined
    ) => Runnable | null | undefined)
    | undefined
  readonly "~cause"?: (() => Cause.Cause<unknown> | undefined) | undefined
}

/**
 * The runtime of a placement of a bound child, which `View.Child.bound` carries.
 *
 * @internal
 */
export interface Placing {
  readonly mount: (owner: Instance, rec: Rec, parent: unknown) => void
  /** A new `Rec` in place of `old`, or `undefined` to patch `old` as any child. */
  readonly patch: (inst: Instance, old: Rec, view: View.Child<any, any>) => Rec | undefined
  /** Whether it took the release, so the kernel leaves `rec` alone. */
  readonly release: (owner: Instance, rec: Rec) => boolean
}

/**
 * A binding's runtime, which every binding `Component.child` and
 * `Component.childMany` make carries, so an app that binds no child doesn't
 * bundle it.
 *
 * @internal
 */
export type BindRun = (inst: Instance, record: Bindings) => void

/** @internal */
export type Bindings = { readonly [name: string]: unknown }

interface Binding {
  readonly "~run": BindRun
  readonly place: Placer
}

type Placer = (...args: ReadonlyArray<any>) => View.Child<any, any> | null

/**
 * The children an instance binds, by path segment.
 *
 * @internal
 */
export interface Bound {
  readonly run: BindRun
  /** Ends every child, so the next bind starts them again. */
  readonly clear: () => void
  /** What `children` returned last, which the view places from. */
  record: Bindings
  /** `h.children` for `record`, made on its first render. */
  placers: Record<string, Placer> | undefined
  readonly entries: ReadonlyMap<string, BoundEntry>
}

/** @internal */
export interface BoundEntry {
  /** `undefined` while a lazy child loads or a feature child waits for its Layer. */
  readonly inst: Instance | undefined
  readonly placed: Rec | undefined
  /** Holds the child's latest binding in `v`. */
  readonly home: Rec
}

/** @internal */
export interface Next {
  readonly model: unknown
  readonly commands: ReadonlyArray<unknown>
  readonly events: ReadonlyArray<unknown>
  readonly lists?: ReadonlyArray<unknown> | undefined
  readonly sends?: ReadonlyArray<unknown> | undefined
  readonly viewTransition?: ReadonlyArray<string> | undefined
}

/** @internal */
export type FailedIn = MessageLog.FailedIn

/** @internal */
export interface Env {
  ctx: Context.Context<any> | undefined
  cause: Cause.Cause<unknown> | undefined
  readonly waiting: Array<() => void>
  readonly parent?: Env | undefined
}

/** @internal */
export type Recorder = (
  inst: Instance,
  draft: { readonly _tag: string; readonly [field: string]: unknown }
) => number | undefined | void

/** @internal */
export interface Issued {
  readonly seq: number
  readonly index: number
}

interface Issuable {
  readonly "~run": (
    inst: Instance,
    seq: number | undefined | void,
    index: number,
    message: string | undefined
  ) => void
}

/** @internal */
export interface Runs {
  readonly running: (name: string, groupKey: string | undefined) => boolean
  readonly pending: () => ReadonlyArray<
    { readonly name: string; readonly status: string }
  >
}

/**
 * Opt-in phase timing. Each hook gets the `now` reading from before its
 * phase, and `now` is read only for phases with a hook. `flush` gets `held`
 * when a transition holds the flush, which resumes later.
 *
 * @internal
 */
export interface Slow {
  readonly now: () => bigint
  readonly update?:
    | ((from: bigint, inst: Instance, message: unknown) => void)
    | undefined
  readonly view?: ((from: bigint, inst: Instance) => void) | undefined
  readonly flush?: ((from: bigint, held?: boolean) => void) | undefined
}

/** @internal */
export interface Tree {
  readonly host: Host
  readonly slow?: Slow | undefined
  readonly report: (
    path: string,
    where: FailedIn,
    cause: Cause.Cause<unknown>,
    /** No `onFailure`, and no `fallback` that renders. */
    unhandled?: boolean
  ) => void
  readonly init: (inst: Instance) => Next
  readonly onEmit?: ((event: unknown) => unknown) | undefined
  readonly log?: Recorder | undefined
  readonly fallback?:
    | ((cause: Cause.Cause<unknown>) => View.Node<any, any>)
    | undefined
  readonly schedule: (task: () => void) => void
  readonly follow?: ((late?: boolean) => <A>(f: () => A) => A) | undefined
  /** Runs `f` as if from a task of its own, so what it logs follows from no current fact. */
  readonly apart?: (<A>(f: () => A) => A) | undefined
  /** The active fact's `seq`, when logging is enabled. */
  readonly origin?: (() => number | undefined) | undefined
  /** Runs `f` with `cause` as the active fact's `seq`, when logging is enabled. */
  readonly under?: (<A>(cause: number | undefined, f: () => A) => A) | undefined
  owned?: Set<Fiber.Fiber<unknown, unknown>> | undefined
  /** How many entries into the tree are running. Its `starts` run when the outermost returns. */
  entered: number
  readonly starts: Array<() => void>
  readonly context?: Context.Context<any> | undefined
  closing?: Set<Fiber.Fiber<any, any>> | undefined
  building?: Set<{ readonly flush: number }> | undefined
  flush?: (() => number) | undefined
  builds?: number | undefined
  failedBuild?: number | undefined
  cached?: (() => void) | undefined
  readonly onCache?: ((cache: any) => void) | undefined
  watched?:
    | ((inst: Instance, query: string, argsKey: string) => void)
    | undefined
  served?: ((inst: Instance) => string | undefined) | undefined
  drawn?: ((inst: Instance, drawn: boolean) => void) | undefined
  /**
   * Holds back the bound child at `rec` and `path` while its module or
   * the state it starts from loads, then calls `go`. Returns what lets it
   * go first, as when the binding ends, or `undefined` when it can start now.
   */
  defer?:
    | ((owner: Instance, rec: Rec, path: string, component: Runnable, go: () => void) => (() => void) | undefined)
    | undefined
  /**
   * Whether `rec`, a placement of the bound child at `path` that waits for
   * its module or state, keeps the nodes the server wrote for it there.
   * `resumePlace` then calls `go`, which builds the child's nodes, with
   * those nodes.
   */
  holdPlace?: ((owner: Instance, rec: Rec, path: string) => boolean) | undefined
  resumePlace?: ((rec: Rec, go: () => void) => void) | undefined
  work?: ((idle: boolean) => boolean) | undefined
  committing?: Array<() => void> | undefined
  committed?: Array<() => void> | undefined
  head?:
    | { readonly value: unknown; readonly title: string | undefined }
    | undefined
  transitions?: Transitions | undefined
  shared?: unknown
  drew?: boolean | undefined
  holds?:
    | ((child: Instance, inst: Instance, view: View.Child<any, any>) => boolean)
    | undefined
  held?: ((at: string) => boolean) | undefined
  dirty: Array<Instance>
  scheduled: boolean
  flushing: boolean
  closed: boolean
}

/** @internal */
export class Rec {
  declare v: View.Node<any, any>
  declare node: any
  declare kids: Array<Rec> | undefined
  declare inst: Instance
  declare plain: boolean
  constructor(
    v: View.Node<any, any>,
    node: unknown,
    kids: Array<Rec> | undefined,
    inst: Instance
  ) {
    this.v = v
    this.node = node
    this.kids = kids
    this.inst = inst
    this.plain = false
  }
}

/** @internal */
export interface Owned {
  /** The reports of the mounted readers as the last render pass settled them. */
  collected: ReadonlyArray<unknown>
  /** Preserve saved reports until hydration or pending reader restores settle. */
  held: boolean
}

/** @internal */
export class Instance {
  declare readonly tree: Tree
  declare readonly component: Runnable
  declare readonly parent: Instance | undefined
  declare readonly at: Rec | undefined
  declare under: string | undefined
  declare readonly depth: number
  declare props: unknown
  declare env: Env
  model: unknown = undefined
  rendered: Rec | undefined = undefined
  dirty = false
  closed = false
  failure: Cause.Cause<unknown> | undefined = undefined
  live = 0
  lazy: unknown = undefined
  placed: Map<string, Placed> | undefined = undefined
  closers: Array<() => void> | undefined = undefined
  declare runs: Runs | undefined
  declare results: unknown
  declare hold: ((go: () => void) => boolean) | undefined
  declare swaps:
    | Array<(waits: Array<Fiber.Fiber<unknown, unknown>>) => void>
    | undefined
  declare look: ((owner: any, optional?: boolean) => unknown) | undefined
  // Rebinds a reader whose `select` picks another member, before it renders.
  declare reselect: (() => void) | undefined
  declare owning: Owned | undefined
  declare reading: unknown
  declare bound: Bound | undefined
  named: string | undefined = undefined
  constructor(
    tree: Tree,
    component: Runnable,
    parent: Instance | undefined,
    at: Rec | undefined,
    props: unknown,
    env: Env
  ) {
    this.tree = tree
    this.component = component
    this.parent = parent
    this.at = at
    this.under = slot
    this.depth = parent === undefined ? 0 : parent.depth + 1
    this.props = props
    this.env = env
  }
  get path(): string {
    if (this.named !== undefined) return this.named
    const at = this.at
    if (at === undefined) {
      return this.named = "/" + this.component.definition.name
    }
    const view = at.v as View.Child<any, any>
    return this.named = (this.under || this.parent!.path) + "/" +
      segmentOf(view.component, view.key)
  }
  /**
   * The message `handler` produces, unsent: `undefined` when it produces none, fails or the instance is closed.
   * `read` is called only for a function handler, and a failed read is the handler's failure.
   */
  message(
    handler: unknown,
    read: () => unknown,
    where: FailedIn = "event"
  ): unknown {
    if (this.closed) return undefined
    if (typeof handler !== "function") return handler
    try {
      return handler(read())
    } catch (error) {
      fail(this, where, Cause.die(error))
      return undefined
    }
  }
  fire(
    handler: unknown,
    payload: unknown,
    source: unknown,
    where: FailedIn = "event"
  ): boolean {
    const message = this.message(handler, () => payload, where)
    if (message === undefined) return false
    send(this, message, source)
    return true
  }
}

interface Placed {
  rec: Rec
  content: unknown
}

let slot: string | undefined
let busy = 0
let receiving: Instance | undefined
let shown = 0
const born: Array<Instance | Rec> = []
let fallen: Instance | undefined

/** @internal */
export const rendering = { _tag: "Render" } as const

/** @internal */
export const rendered = { _tag: "Rendered" } as const

const emptyText: View.Text = { _tag: "Text", text: "" }

// A held child's placeholder, compared by identity.
const heldText: View.Text = { _tag: "Text", text: "" }

/**
 * Holds the place of a child that can't start yet, which a patch keeps.
 *
 * @internal
 */
export const placeholder = (owner: Instance): Rec => create(owner, heldText)

const fallbackOf = (
  owner: Instance,
  view: View.Child<any, any>,
  cause: Cause.Cause<unknown> | undefined
): View.Node<any, any> => {
  const fallback = view.fallback
  if (dev) shown++
  if (fallback === undefined) return emptyText
  try {
    return View.children([
      fallback(
        (cause === undefined
          ? AsyncResult.initial(true)
          : AsyncResult.failure(cause)) as any
      )
    ])[0] ?? emptyText
  } catch (error) {
    owner.tree.schedule(() => fail(owner, "fallback", Cause.die(error)))
    return emptyText
  }
}

const inFallback = <A>(owner: Instance, f: () => A): A => {
  const outer = fallen
  fallen = owner
  try {
    return f()
  } finally {
    fallen = outer
  }
}

const rootFallback = (
  inst: Instance,
  cause: Cause.Cause<unknown>
): View.Node<any, any> => {
  const tree = inst.tree
  try {
    return tree.fallback?.(cause) ?? emptyText
  } catch (error) {
    const failure = Cause.die(error)
    tree.log?.(inst, {
      _tag: "Failed",
      props: inst.props,
      in: "fallback",
      cause: failure
    })
    tree.report(inst.path, "fallback", failure)
    return emptyText
  }
}

/** @internal */
export const stand = (
  inst: Instance,
  cause: Cause.Cause<unknown>,
  parentNode?: unknown
): Rec => {
  const parent = inst.parent
  const outer = slot
  const from = born.length
  slot = inst.under
  try {
    return parent === undefined
      ? create(inst, rootFallback(inst, cause), parentNode)
      : create(
        parent,
        fallbackOf(parent, inst.at!.v as View.Child<any, any>, cause),
        parentNode
      )
  } catch (error) {
    orphans(from)
    // A root's crash is already `RootCrashed`.
    inst.tree.report(
      inst.path,
      "fallback",
      Cause.die(error),
      parent !== undefined
    )
    return create(inst, emptyText)
  } finally {
    slot = outer
  }
}

/** @internal */
export const fail = (
  inst: Instance,
  where: FailedIn,
  cause: Cause.Cause<unknown>,
  update?: { readonly message: unknown; readonly source: unknown },
  from?: number,
  name?: string,
  issued?: Issued
): void => {
  if (inst.closed) return
  const tree = inst.tree
  const log = tree.log
  if (log !== undefined) {
    log(inst, {
      _tag: "Failed",
      props: inst.props,
      in: where,
      name,
      cause,
      update,
      issued
    })
  }
  inst.failure = cause
  const old = inst.rendered
  const path = inst.path
  close(inst)
  if (from !== undefined) orphans(from)
  const at = inst.at
  if (old !== undefined) {
    const host = tree.host
    const first = nodeOf(old)
    const parentNode = host.parentOf(first)
    const fallback = stand(inst, cause, parentNode)
    if (parentNode != null) {
      place(host, parentNode, fallback, first)
      unplace(host, parentNode, old)
      wake(tree)
    }
    if (at === undefined) inst.rendered = fallback
    else {
      inst.rendered = undefined
      at.kids = [fallback]
      if (dev) tree.schedule(() => recheck(inst.parent!))
    }
  }
  const view = at?.v as View.Child<any, any> | undefined
  const onFailure = view?.onFailure
  if (onFailure !== undefined) {
    const parent = upOf(inst)
    tree.schedule(() => parent.fire(onFailure, AsyncResult.failure(cause), inst, "onFailure"))
  }
  tree.report(
    path,
    where,
    cause,
    view !== undefined && onFailure === undefined && view.fallback === undefined
  )
}

const upOf = (inst: Instance): Instance =>
  ((inst.at!.v as View.Child<any, any>).owner as Instance | undefined) ??
    inst.parent!

const recheckPlaced = (author: Instance): void => {
  try {
    checkPlaced(author)
  } catch (error) {
    fail(author, "view", Cause.die(error))
  }
}

const recheck = (inst: Instance): void => {
  if (inst.closed || inst.rendered === undefined) return
  try {
    checkShown(inst.path, [inst.rendered])
  } catch (error) {
    fail(inst, "view", Cause.die(error))
  }
}

const orphans = (from: number): void => {
  for (let index = from; index < born.length; index += 2) {
    release(born[index] as Instance, born[index + 1] as Rec)
  }
  born.length = from
}

// A drain starts this many Commands, and the rest after a yield, so a loop of synchronous Commands can't freeze the page.
const inlineStarts = 100

/**
 * Runs `f` as an entry into `tree`. The Commands issued while any entry
 * into it runs start in order when the outermost one returns.
 *
 * @internal
 */
export const enter = <A>(tree: Tree, f: () => A): A => {
  tree.entered++
  try {
    return f()
  } finally {
    leave(tree)
  }
}

/**
 * Queues a Command's start for when the outermost entry into `tree` returns,
 * or starts it now outside any.
 *
 * @internal
 */
export const later = (tree: Tree, start: () => void): void => {
  tree.starts.push(start)
  if (tree.entered === 0) {
    tree.entered = 1
    leave(tree)
  }
}

/**
 * Ends an entry into `tree`. The outermost starts the queued Commands, as
 * from a task of their own.
 *
 * @internal
 */
export const leave = (tree: Tree): void => {
  if (tree.entered > 1 || tree.starts.length === 0) tree.entered--
  else if (tree.apart === undefined) drain(tree)
  else tree.apart(() => drain(tree))
}

const drain = (tree: Tree): void => {
  const starts = tree.starts
  let index = 0
  try {
    while (index < starts.length && index < inlineStarts) starts[index++]!()
  } finally {
    starts.splice(0, index)
    if (starts.length === 0) tree.entered--
    // The rest start after a yield. The entry stays open until then, so new starts queue behind them.
    else {
      Effect.runForkWith(
        withScheduler(tree.context ?? (Context.empty() as Context.Context<any>))
      )(Effect.andThen(Effect.yieldNow, Effect.sync(() => leave(tree))))
    }
  }
}

/** @internal */
export const send = (
  inst: Instance,
  message: unknown,
  source?: unknown
): void => {
  const tree = inst.tree
  tree.entered++
  try {
    receive(inst, message, source)
  } finally {
    leave(tree)
  }
}

const receive = (
  inst: Instance,
  message: unknown,
  source: unknown
): void => {
  const transitions = inst.tree.transitions
  if (transitions?.waits(inst)) {
    return transitions.wait(() => send(inst, message, source))
  }
  renderAbove(inst)
  if (inst.closed) return
  const slow = inst.tree.slow
  const from = slow?.update && slow.now()
  let next: Next | undefined
  try {
    next = inst.component.update(
      inst.model,
      message as never,
      inst.props,
      inst.results,
      inst.look,
      inst.owning?.collected
    )
  } catch (error) {
    return fail(inst, "update", Cause.die(error), { message, source })
  }
  if (from !== undefined) slow!.update!(from, inst, message)
  if (next === undefined) return
  const seq = inst.tree.log?.(inst, {
    _tag: "Update",
    source,
    message,
    props: inst.props,
    model: next.model,
    commands: next.commands,
    events: next.events,
    lists: next.lists,
    sends: next.sends,
    viewTransition: next.viewTransition
  })
  if (next.model !== inst.model) {
    inst.model = next.model
    markDirty(inst)
  }
  if (next.viewTransition !== undefined) {
    transitions?.request(next.viewTransition)
  }
  if (next.commands.length > 0) issueAll(inst, next, seq, messageTag(message))
  applied(inst, next, seq)
}

const messageTag = (message: unknown): string | undefined => {
  if (typeof message !== "object" || message === null) return undefined
  const tag = (message as { readonly _tag?: unknown })._tag
  return typeof tag === "string" ? tag : undefined
}

const issueAll = (
  inst: Instance,
  next: Next,
  seq: number | undefined | void,
  message: string | undefined
): void => {
  const commands = next.commands
  for (let index = 0; index < commands.length; index++) {
    if (inst.closed) return
    ;(commands[index] as Issuable)["~run"](inst, seq, index, message)
  }
}

const applied = (
  inst: Instance,
  next: Next,
  seq: number | undefined | void
): void => {
  if (inst.closed) return
  inst.component["~sync"]?.(inst, next, seq)
  const events = next.events
  if (events.length === 0) return
  const at = inst.at
  const to = at === undefined ? inst : upOf(inst)
  for (let index = 0; index < events.length; index++) {
    if (inst.closed) return
    const onEmit = at === undefined
      ? inst.tree.onEmit
      : (at.v as View.Child<any, any>).onEmit
    if (onEmit === undefined) return
    let message: unknown
    try {
      message = onEmit(events[index])
    } catch (error) {
      fail(to, "onEmit", Cause.die(error))
      return
    }
    if (at !== undefined && message !== undefined) send(to, message, inst)
  }
}

/** @internal */
export const wake = (tree: Tree): void => {
  if (tree.scheduled) return
  tree.scheduled = true
  tree.schedule(() => flush(tree))
}

/** @internal */
export const markDirty = (inst: Instance): void => {
  if (inst.dirty) return
  inst.dirty = true
  inst.tree.dirty.push(inst)
  wake(inst.tree)
}

const byDepth = (a: Instance, b: Instance): number => a.depth - b.depth

/** @internal */
export const renderAbove = (inst: Instance): void => {
  const dirty = inst.tree.dirty
  if (busy > 0 || dirty.length === 0) return
  const above: Array<Instance> = []
  let top = -1
  let drawn = inst.under !== undefined
  for (let at = inst.parent; at !== undefined; at = at.parent) {
    if (at.dirty) top = above.length
    above.push(at)
    if (at.under !== undefined) drawn = true
  }
  if (drawn) {
    const path = inst.path
    above.length = 0
    for (let index = 0; index < dirty.length; index++) {
      const at = dirty[index]!
      if (at.dirty && path.startsWith(at.path + "/")) above.push(at)
    }
    above.sort(byPathLength)
    top = above.length - 1
  }
  if (top < 0) return
  const outer = receiving
  receiving = inst
  try {
    for (let index = top; index >= 0; index--) {
      const next = above[index]!
      if (next.closed) return
      if (next.dirty) renderDirty(next)
    }
  } finally {
    receiving = outer
  }
}

const byPathLength = (a: Instance, b: Instance): number => b.path.length - a.path.length

const renderDirty = (inst: Instance): void => {
  const log = inst.tree.log
  inst.tree.drew = true
  if (log !== undefined) log(inst, rendering)
  render(inst)
  if (log !== undefined) log(inst, rendered)
}

/** @internal */
export const flush = (
  tree: Tree,
  from = tree.slow?.flush && tree.slow.now()
): void => {
  tree.entered++
  try {
    flushNow(tree, from)
  } finally {
    leave(tree)
  }
}

const flushNow = (tree: Tree, from: bigint | undefined): void => {
  tree.scheduled = true
  tree.flushing = true
  for (;;) {
    if (tree.closed) return
    if (tree.transitions?.hold()) {
      tree.flushing = false
      if (from !== undefined) tree.slow!.flush!(from, true)
      return
    }
    const batch = tree.dirty
    if (tree.work?.(batch.length === 0)) continue
    if (batch.length === 0) {
      // Include renders triggered by `beforeCommit` mounts in this flush.
      const committing = tree.committing
      if (committing === undefined) break
      tree.committing = undefined
      for (let index = 0; index < committing.length; index++) {
        committing[index]!()
      }
      continue
    }
    tree.dirty = []
    if (batch.length > 1) batch.sort(byDepth)
    for (let index = 0; index < batch.length; index++) {
      const inst = batch[index]!
      if (inst.dirty && !inst.closed) renderDirty(inst)
    }
  }
  tree.scheduled = tree.flushing = false
  // A host commit can trigger another render with its own callbacks.
  const committed = tree.committed
  tree.committed = undefined
  tree.host.commit?.()
  if (committed !== undefined) {
    for (let index = 0; index < committed.length; index++) committed[index]!()
  }
  if (from !== undefined) tree.slow!.flush!(from)
  if (dev) checkRemounts(tree)
}

// A view is called through this, as it may have a `call` of its own.
const callView = Function.prototype.call

/**
 * Calls `component`'s view with the state of `inst`. `store` is where
 * `h.lazy` keeps its nodes.
 *
 * @internal
 */
export const draw = (
  inst: Instance,
  component: Runnable,
  store: Instance | undefined
): View.Node<any, any> | undefined => {
  const view = component.view ?? component["~content"]!
  return callView.call(
    view,
    component,
    inst.model,
    inst.props,
    inst.runs?.running,
    inst.results,
    View.takesPathSource(view) ? inst : inst.path,
    inst.look,
    store
  )
}

const viewOf = (inst: Instance): View.Node<any, any> | undefined => {
  const slow = inst.tree.slow
  const from = slow?.view && slow.now()
  try {
    const tree = draw(inst, inst.component, inst)
    if (from !== undefined) slow!.view!(from, inst)
    if (dev && tree !== undefined) {
      const author = checkPaths(inst, tree)
      if (author !== undefined) inst.tree.schedule(() => recheckPlaced(author))
    }
    return tree
  } catch (error) {
    fail(inst, "view", Cause.die(error))
    return undefined
  }
}

/** @internal */
export const authorOf = (inst: Instance): Instance =>
  inst.at !== undefined &&
    (inst.at.v as View.Child<any, any>).view !== undefined
    ? inst.parent!
    : inst

// Inits `inst`: its Model, Commands and first sync, without its view.
const boot = (inst: Instance): readonly [Next, number | undefined | void] | undefined => {
  let first: Next
  const component = inst.component
  try {
    inst.tree.drew = true
    first = inst.tree.init(inst)
  } catch (error) {
    fail(inst, "init", Cause.die(error))
    return undefined
  }
  inst.model = first.model
  const seq = inst.tree.log?.(inst, {
    _tag: "Mounted",
    props: inst.props,
    model: first.model,
    commands: first.commands,
    events: first.events,
    adopted: false
  })
  component.boot?.(inst)
  issueAll(inst, first, seq, "init")
  component["~first"]?.(inst)
  return inst.closed ? undefined : [first, seq]
}

/**
 * Draws `inst`'s view and builds its nodes, unplaced.
 *
 * @internal
 */
export const paint = (inst: Instance, parent?: unknown): Rec | undefined => {
  const outer = slot
  const from = born.length
  const fallbacks = shown
  const by = authorOf(inst)
  slot = by === inst ? undefined : inst.path
  busy++
  try {
    // A dirty bound child placed before its own render follows its shared reads first.
    const dirty = inst.dirty
    inst.dirty = false
    if (dirty && !follow(inst)) return undefined
    const tree = viewOf(inst)
    if (tree === undefined) return undefined
    let rendered: Rec
    try {
      rendered = create(by, tree, parent)
      if (dev && shown !== fallbacks) checkShown(inst.path, [rendered])
    } catch (error) {
      fail(inst, "view", Cause.die(error), undefined, from)
      return undefined
    }
    if (inst.closed) {
      release(inst, rendered)
      return undefined
    }
    return inst.rendered = rendered
  } finally {
    busy--
    born.length = from
    slot = outer
  }
}

const start = (inst: Instance, parent?: unknown): Rec | undefined => {
  busy++
  try {
    const booted = boot(inst)
    const rendered = booted && paint(inst, parent)
    if (rendered !== undefined) applied(inst, booted![0], booted![1])
    return rendered
  } finally {
    busy--
  }
}

/**
 * Starts a child `owner` binds, at `rec`, without drawing it: its path is
 * fixed under `owner`, and it resolves its services from `env`.
 *
 * @internal
 */
export const bindChild = (owner: Instance, rec: Rec, component: Runnable, env: Env): Instance => {
  const outer = slot
  slot = undefined
  busy++
  try {
    const child = rec.inst = new Instance(
      owner.tree,
      component,
      owner,
      rec,
      (rec.v as View.Child<any, any>).props,
      env
    )
    owner.live++
    if (dev) noteMounted(child)
    const booted = boot(child)
    if (booted !== undefined) applied(child, booted[0], booted[1])
    return child
  } finally {
    busy--
    slot = outer
  }
}

/**
 * Binds what a component's `children` returned, with the runtime its
 * bindings carry.
 *
 * @internal
 */
export const bind = (inst: Instance, evaluate: () => Bindings): void => {
  if (inst.closed) return
  let record: Bindings
  try {
    record = evaluate()
  } catch (error) {
    return fail(inst, "update", Cause.die(error))
  }
  let run = inst.bound?.run
  for (const name in record) {
    if (run !== undefined) break
    run = (record[name] as Partial<Binding> | null | undefined)?.["~run"]
  }
  if (run !== undefined) run(inst, record)
}

const none: ReadonlyArray<never> = []

/**
 * The live children `inst` binds that its view doesn't place now.
 *
 * @internal
 */
export const unplaced = (inst: Instance): ReadonlyArray<Instance> => {
  const bound = inst.bound
  if (bound === undefined) return none
  const out: Array<Instance> = []
  for (const entry of bound.entries.values()) {
    const child = entry.inst
    if (child !== undefined && entry.placed === undefined && !child.closed) out.push(child)
  }
  return out
}

/**
 * Whether `inst` or an instance above it is a bound child no view places now.
 *
 * @internal
 */
export const away = (inst: Instance): boolean => {
  for (let at: Instance | undefined = inst; at?.parent !== undefined; at = at.parent) {
    if (at.rendered === undefined && (at.at!.v as View.Child<any, any>).bound !== undefined) return true
  }
  return false
}

const empty = (): null => null

/**
 * `h.children`: a placer for each binding, from what `children` returned
 * last for the instance, or from `evaluate` for a view called by hand.
 *
 * @internal
 */
export const placers = (source: unknown, evaluate: () => Bindings): Record<string, Placer> => {
  const bound = source instanceof Instance ? source.bound : undefined
  return bound === undefined ? placersOf(evaluate()) : bound.placers ??= placersOf(bound.record)
}

const placersOf = (record: Bindings): Record<string, Placer> => {
  const out: Record<string, Placer> = {}
  for (const name in record) {
    const binding = record[name] as Binding | null | undefined | false
    out[name] = binding ? binding.place : empty
  }
  return out
}

/**
 * Why `view`'s child can't be shown yet: its lazy load's failure, or
 * `owner`'s missing Layer.
 *
 * @internal
 */
export const causeOf = (owner: Instance, view: View.Child<any, any>): Cause.Cause<unknown> | undefined =>
  (view.component as Runnable)["~cause"]?.() ?? owner.env.cause

/**
 * Shows `view`'s fallback in place of a child that can't be shown yet.
 *
 * @internal
 */
export const showFallback = (
  owner: Instance,
  view: View.Child<any, any>,
  cause: Cause.Cause<unknown> | undefined,
  parent?: unknown
): Rec => inFallback(owner, () => create(owner, fallbackOf(owner, view, cause), parent))

// Runs what a render does before the view; false if `inst` failed in it.
const follow = (inst: Instance): boolean => {
  try {
    inst.component["~render"]?.(inst)
  } catch (error) {
    fail(inst, "view", Cause.die(error))
  }
  return !inst.closed
}

const render = (inst: Instance): void => {
  inst.dirty = false
  if (inst.rendered === undefined) {
    // A bound child no view places has no view, but follows its shared reads.
    if ((inst.at?.v as View.Child<any, any> | undefined)?.bound !== undefined) follow(inst)
    return
  }
  const outer = slot
  const from = born.length
  const fallbacks = shown
  const by = authorOf(inst)
  slot = by === inst ? undefined : inst.path
  busy++
  try {
    inst.component["~render"]?.(inst)
    const tree = viewOf(inst)
    if (tree === undefined) return
    inst.rendered = patch(by, inst.rendered!, tree)
    if (dev && shown !== fallbacks) checkShown(inst.path, [inst.rendered])
  } catch (error) {
    fail(inst, "view", Cause.die(error), undefined, from)
  } finally {
    busy--
    born.length = from
    slot = outer
  }
}

/**
 * Ends what `inst` drew and the children it binds, which start again.
 *
 * @internal
 */
export const clear = (inst: Instance): void => {
  if (inst.rendered !== undefined) {
    const lost = dev ? lostIn(inst.tree) : 0
    inst.rendered = patch(authorOf(inst), inst.rendered, emptyText)
    if (dev) noteCleared(inst.tree, lost)
  }
  inst.bound?.clear()
}

/** @internal */
export const close = (inst: Instance): void => {
  if (inst.closed) return
  inst.closed = true
  inst.tree.drew = true
  inst.lazy = undefined
  if (inst.parent !== undefined) inst.parent.live--
  const by = authorOf(inst)
  if (inst.rendered !== undefined && by.live > 0) release(by, inst.rendered)
  const log = inst.tree.log
  if (log !== undefined) log(inst, { _tag: "Unmounted" })
  const closers = inst.closers
  if (closers !== undefined) {
    for (let index = closers.length - 1; index >= 0; index--) {
      closers[index]!()
    }
  }
}

const released = undefined as unknown as Instance

// Counts bound children whose nodes a release kept, to move them: a host's `clear` would drop them.
let kept = 0

/** @internal */
export const release = (owner: Instance, rec: Rec): void => {
  if (owner.live === 0) return
  const view = rec.v
  const kids = rec.kids
  if (view._tag === "Child") {
    if ((view.bound as Placing | undefined)?.release(owner, rec)) {
      kept++
      return
    }
    if (kids === undefined) return close(rec.inst)
    if (rec.inst === owner) {
      owner.live--
      rec.inst = released
    }
  } else if (view._tag === "Element") {
    if (view.mount !== undefined) {
      owner.live--
      ;(view.mount as unknown as Attachable)["~detach"](rec)
    }
  } else if (view._tag === "Outlet") {
    if (rec.inst !== owner) return
    rec.inst = released
    owner.live--
    if (owner.placed!.get(view.name)?.rec === rec) {
      owner.placed!.delete(view.name)
    }
    owner = owner.parent!
  }
  if (kids !== undefined) {
    for (let index = kids.length - 1; index >= 0; index--) {
      release(owner, kids[index]!)
    }
  }
}

/** @internal */
export const nodeOf = (rec: Rec): any => {
  while (rec.node === undefined) {
    rec = rec.kids !== undefined
      ? rec.kids[0]!
      : rec.inst.rendered!
  }
  return rec.node
}

const lastNodeOf = (rec: Rec): any => {
  while (rec.node === undefined) {
    rec = rec.kids !== undefined
      ? rec.kids[rec.kids.length - 1]!
      : rec.inst.rendered!
  }
  return rec.node
}

/** @internal */
export const place = (
  host: Host,
  parent: unknown,
  rec: Rec,
  before: unknown
): void => {
  if (rec.node !== undefined) host.insert(parent, rec.node, before)
  else if (rec.kids === undefined) {
    place(host, parent, rec.inst.rendered!, before)
  } else {for (let index = 0; index < rec.kids.length; index++) {
      place(host, parent, rec.kids[index]!, before)
    }}
}

// Released first: a bound child it places keeps its nodes until the flush ends, for a placement later in the flush.
const remove = (inst: Instance, parent: unknown, rec: Rec): void => {
  release(inst, rec)
  for (const node of nodesOf(rec, [])) inst.tree.host.remove(parent, node)
}

/** @internal */
export const nodesOf = (rec: Rec, out: Array<unknown>): Array<unknown> => {
  if (rec.node !== undefined) out.push(rec.node)
  else if (rec.kids === undefined) nodesOf(rec.inst.rendered!, out)
  else {for (let index = 0; index < rec.kids.length; index++) {
      nodesOf(rec.kids[index]!, out)
    }}
  return out
}

/** @internal */
export const unplace = (host: Host, parent: unknown, rec: Rec): void => {
  for (const node of nodesOf(rec, [])) host.remove(parent, node)
}

/** @internal */
export const mountChild = (owner: Instance, rec: Rec, parent?: unknown): void => {
  const view = rec.v as View.Child<any, any>
  if (view.bound !== undefined) {
    born.push(owner, rec)
    return (view.bound as Placing).mount(owner, rec, parent)
  }
  let component = view.component as any
  let env = owner.env
  if (owner === fallen) {
    while (env.ctx === undefined && env.parent !== undefined) {
      env = env.parent
    }
  }
  const at = slot
  let held: Rec | undefined
  const loaded = component["~load"] === undefined
    ? component
    : component["~load"](owner, rec, at)
  if (loaded === undefined) {
    held = showFallback(owner, view, component["~cause"](), parent)
  } else if (loaded !== null && FeatureId in (component = loaded)) {
    const ctx = env.ctx
    if (ctx === undefined) {
      if (dev) checkFallback(owner.path, view)
      held = showFallback(owner, view, env.cause, parent)
      if (env.cause === undefined) {
        env.waiting.push(() => settle(owner, rec, at))
      }
    } else {
      const found = Context.getOrUndefined(ctx, component) as any
      if (found === undefined) {
        throw new Error(owner.path + ": nothing provides " + component.key)
      }
      component = found.component
      env = {
        ctx: Context.merge(ctx, found.context),
        cause: undefined,
        waiting: []
      }
    }
  } else if (
    loaded === null || owner.tree.host.hold?.(owner, rec, at, component)
  ) {
    held = create(owner, heldText)
  }
  const child = rec.inst = held === undefined
    ? new Instance(owner.tree, component, owner, rec, view.props, env)
    : owner
  owner.live++
  born.push(owner, rec)
  if (dev && held === undefined) noteMounted(child)
  if (held !== undefined) rec.kids = [held]
  else if (start(child, parent) === undefined) {
    rec.kids = [stand(child, child.failure!, parent)]
  } else if (owner.closed) close(child)
}

/** @internal */
export const settle = (
  owner: Instance,
  rec: Rec,
  at: string | undefined
): void => {
  if (rec.inst !== owner || owner.closed) return
  const host = owner.tree.host
  const old = rec.kids![0]!
  const outer = slot
  slot = at
  try {
    if (
      owner.env.ctx === undefined &&
      FeatureId in (rec.v as View.Child<any, any>).component
    ) {
      rec.kids![0] = inFallback(
        owner,
        () =>
          patch(
            owner,
            old,
            fallbackOf(owner, rec.v as View.Child<any, any>, owner.env.cause)
          )
      )
      return
    }
    const first = nodeOf(old)
    const parentNode = host.parentOf(first)
    rec.kids = undefined
    owner.live--
    try {
      mountChild(owner, rec, parentNode)
    } catch (error) {
      rec.kids = [old]
      owner.live++
      throw error
    }
    place(host, parentNode, rec, first)
    unplace(host, parentNode, old)
    release(owner, old)
  } catch (error) {
    fail(owner, "view", Cause.die(error))
  } finally {
    slot = outer
  }
}

const noContent: ReadonlyArray<View.Node<any, any>> = [emptyText]

const contentOf = (
  view: View.Outlet,
  content: unknown
): ReadonlyArray<View.Node<any, any>> => {
  if (content === undefined) return noContent
  let views = View.children([content as View.Input<any, any>])
  if (views.length === 0) return noContent
  const noText = view.noText
  if (noText !== undefined) {
    views = views.map((node) => {
      if (node._tag === "Text") throw new Error(slot + ": " + noText)
      return node._tag === "Outlet" && node.noText !== noText
        ? { _tag: "Outlet", name: node.name, noText }
        : node
    })
  }
  if (dev) checkContent(slot!, views)
  return views
}

/** @internal */
export const failLater = (inst: Instance, error: unknown): void =>
  inst.tree.schedule(() => fail(inst, "view", Cause.die(error)))

const slotOf = (receiver: Instance, name: string): unknown =>
  receiver.at === undefined
    ? undefined
    : (receiver.at.v as View.Child<any, any>).slots?.[name]

const refresh = (receiver: Instance, placed: Placed): void => {
  const rec = placed.rec
  const view = rec.v as View.Outlet
  const content = slotOf(receiver, view.name)
  if (content === placed.content) return
  placed.content = content
  const declarer = receiver.parent!
  const host = receiver.tree.host
  const olds = rec.kids!
  const after = host.nextOf(lastNodeOf(olds[olds.length - 1]!))
  const outer = slot
  const fallbacks = shown
  slot = receiver.path + "/" + slotSegment(view.name)
  try {
    let views = noContent
    try {
      views = contentOf(view, content)
    } catch (error) {
      failLater(declarer, error)
    }
    const kids = rec.kids = patchList(
      declarer,
      host.parentOf(nodeOf(olds[0]!)),
      olds,
      views,
      after
    )
    if (dev && shown !== fallbacks) {
      try {
        checkShown(slot, kids, true)
      } catch (error) {
        failLater(declarer, error)
      }
    }
  } finally {
    slot = outer
  }
}

const setAttrs = (
  host: Host,
  node: unknown,
  attrs: Readonly<Record<string, string>>
): void => {
  if (host.normalizeAttrs !== undefined) {
    attrs = host.normalizeAttrs(node, attrs)
  }
  for (const name in attrs) host.setAttr(node, name, attrs[name])
}

const setProps = (
  host: Host,
  node: unknown,
  props: Readonly<Record<string, unknown>>
): void => {
  for (const name in props) host.setProp(node, name, props[name])
}

/** @internal */
export const create = (
  inst: Instance,
  view: View.Node<any, any>,
  parent?: unknown
): Rec => {
  const host = inst.tree.host
  switch (view._tag) {
    case "Text":
      return new Rec(view, host.createText(view.text), undefined, inst)
    case "Element": {
      if (view.owned?.length) view = owned(inst, view, view.owned)
      const node = host.createElement(view.tag, view.props, parent)
      if (view.attrs !== View.noFields) setAttrs(host, node, view.attrs)
      const views = view.children
      let kids: Array<Rec> | undefined
      if (dev && views.length > 1) checkKeys(inst.path, views)
      if (views.length > 0) {
        kids = new Array(views.length)
        for (let index = 0; index < views.length; index++) {
          place(host, node, kids[index] = create(inst, views[index]!, node), null)
        }
      }
      if (view.props !== View.noFields) setProps(host, node, view.props)
      host.made?.(node, inst)
      const rec = new Rec(view, node, kids, inst)
      if (
        view.handlers !== View.noFields || view.eventOptions !== View.noFields
      ) host.setEvents(node, rec, true)
      if (view.mount !== undefined) {
        inst.live++
        ;(view.mount as unknown as Attachable)["~attach"](rec)
      }
      return rec
    }
    case "Child": {
      const rec = new Rec(view, undefined, undefined, inst)
      mountChild(inst, rec, parent)
      return rec
    }
    case "Outlet":
      return createOutlet(inst, view, parent)
  }
}

const createOutlet = (
  inst: Instance,
  view: View.Outlet,
  parent?: unknown
): Rec => {
  if (dev) checkDeclarer(inst, view)
  const declarer = inst.parent!
  const content = slotOf(inst, view.name)
  const rec = new Rec(view, undefined, undefined, inst)
  inst.live++
  ;(inst.placed ??= new Map()).set(view.name, { rec, content })
  const outer = slot
  const from = born.length
  const fallbacks = shown
  slot = inst.path + "/" + slotSegment(view.name)
  try {
    const views = contentOf(view, content)
    const kids: Array<Rec> = rec.kids = new Array(views.length)
    for (let index = 0; index < views.length; index++) {
      kids[index] = create(declarer, views[index]!, parent)
    }
    if (dev && shown !== fallbacks) checkShown(slot, kids, true)
  } catch (error) {
    orphans(from)
    rec.kids = [create(declarer, emptyText)]
    failLater(declarer, error)
  } finally {
    slot = outer
  }
  return rec
}

/** @internal */
export const pairs = (
  old: View.Node<any, any>,
  view: View.Node<any, any>
): boolean => {
  if (old === view) return true
  switch (old._tag) {
    case "Element":
      return view._tag === "Element" && old.tag === view.tag &&
        old.elementKey === view.elementKey
    case "Text":
      return view._tag === "Text"
    case "Child":
      return view._tag === "Child" && old.component === view.component &&
        old.key === view.key && old.bound === view.bound
    case "Outlet":
      return view._tag === "Outlet" && old.name === view.name
  }
}

const patch = (inst: Instance, old: Rec, view: View.Node<any, any>): Rec => {
  const prev = old.v
  if (prev === view) {
    if (inst.tree.host.controlled !== undefined && view._tag === "Element") {
      restore(inst.tree.host, old)
    }
    return old
  }
  if (!pairs(prev, view)) return replace(inst, old, view)
  switch (view._tag) {
    case "Text":
      if ((prev as View.Text).text !== view.text) {
        inst.tree.host.setText(old.node, view.text)
      }
      old.v = view
      return old
    case "Element":
      patchElement(inst, old, prev as View.Element<any, any>, view)
      return old
    case "Child":
      return (view.bound as Placing | undefined)?.patch(inst, old, view) ??
        patchChild(inst, old, view)
    case "Outlet": {
      const placed = inst.placed!.get(view.name)
      if (placed?.rec !== old) return old
      if ((prev as View.Outlet).noText !== view.noText) {
        placed.content = refreshed
      }
      old.v = view
      refresh(inst, placed)
      return old
    }
  }
}

/** @internal */
export const applyProps = (inst: Instance, props: unknown): boolean => {
  if (inst.closed || propsEqual(inst.props, props)) return false
  inst.props = props
  inst.tree.log?.(inst, { _tag: "PropsChanged", props })
  inst.component["~sync"]?.(inst)
  return !inst.closed
}

/** @internal */
export const patchChild = (
  inst: Instance,
  old: Rec,
  view: View.Child<any, any>
): Rec => {
  const child = old.inst
  const shown = old.kids
  if (shown === undefined && inst.tree.holds?.(child, inst, view) === true) {
    return old
  }
  old.v = view
  if (shown !== undefined) {
    // The host settles a held child with the latest view.
    if (shown[0]!.v === heldText) return old
    shown[0] = child === inst
      ? inFallback(inst, () => patch(inst, shown[0]!, fallbackOf(inst, view, causeOf(inst, view))))
      : patch(inst, shown[0]!, fallbackOf(inst, view, child.failure))
    return old
  }
  const changed = applyProps(child, view.props)
  if (child.closed) return old
  if (changed || view.view !== undefined) {
    if (child === receiving) markDirty(child)
    else render(child)
  }
  const placed = child.placed
  if (placed !== undefined && !child.closed) {
    for (const entry of placed.values()) {
      refresh(child, entry)
    }
  }
  return old
}

/** @internal */
export const replace = (
  inst: Instance,
  old: Rec,
  view: View.Node<any, any>
): Rec => {
  const host = inst.tree.host
  const parent = host.parentOf(nodeOf(old))
  const next = create(inst, view, parent)
  // Read after `create`: a bound child `view` places moves out of `old`, which leaves a blank.
  place(host, parent, next, nodeOf(old))
  remove(inst, parent, old)
  return next
}

const refreshed = {}

// Only element descendants are scanned. Patching a changed element also patches
// its element ancestors, clearing `plain` so the next restore scans them again.
const restore = (host: Host, rec: Rec): boolean => {
  if (rec.plain) return false
  const view = rec.v as View.Element<any, any>
  let found = false
  const kids = rec.kids
  if (kids !== undefined) {
    for (let index = 0; index < kids.length; index++) {
      const kid = kids[index]!
      if (kid.v._tag === "Element" && restore(host, kid)) found = true
    }
  }
  const props = view.props
  for (const name in props) {
    if (host.controlled!.has(name)) {
      host.setProp(rec.node, name, props[name])
      found = true
    }
  }
  rec.plain = !found
  return found
}

const sameAttrs = (
  before: Readonly<Record<string, string>>,
  attrs: Readonly<Record<string, string>>
): boolean => {
  let count = 0
  for (const name in before) {
    if (before[name] !== attrs[name]) return false
    count++
  }
  for (const _ in attrs) count--
  return count === 0
}

const patchAttrs = (
  host: Host,
  node: unknown,
  before: Readonly<Record<string, string>>,
  attrs: Readonly<Record<string, string>>
): void => {
  if (sameAttrs(before, attrs)) return
  if (host.normalizeAttrs !== undefined) {
    before = host.normalizeAttrs(node, before)
    attrs = host.normalizeAttrs(node, attrs)
  }
  for (const name in before) {
    if (typeof attrs[name] !== "string") {
      host.setAttr(node, name, undefined, before[name])
    }
  }
  for (const name in attrs) {
    const value = attrs[name]
    const previous = before[name]
    if (previous !== value) host.setAttr(node, name, value, previous)
  }
}

const patchProps = (
  host: Host,
  node: unknown,
  was: Readonly<Record<string, unknown>>,
  props: Readonly<Record<string, unknown>>
): void => {
  const controlled = host.controlled
  for (const name in was) {
    if (!(name in props)) host.setProp(node, name, undefined)
  }
  for (const name in props) {
    if (was[name] !== props[name] || controlled?.has(name) === true) {
      host.setProp(node, name, props[name])
    }
  }
}

const patchElement = (
  inst: Instance,
  rec: Rec,
  prev: View.Element<any, any>,
  view: View.Element<any, any>
): void => {
  const host = inst.tree.host
  const node = rec.node
  const layers = view.owned?.length ? view.owned : prev.owned
  if (layers?.length) view = owned(inst, view, layers)
  rec.v = view
  rec.plain = false
  if (prev.attrs !== view.attrs) patchAttrs(host, node, prev.attrs, view.attrs)
  if (
    view.handlers !== prev.handlers || view.eventOptions !== prev.eventOptions
  ) {
    host.setEvents(
      node,
      rec,
      prev.handlers === View.noFields && prev.eventOptions === View.noFields
    )
  }
  const views = view.children
  const olds = rec.kids
  if (dev && views.length > 1) checkKeys(inst.path, views)
  if (olds === undefined) {
    if (views.length > 0) {
      const kids: Array<Rec> = new Array(views.length)
      for (let index = 0; index < views.length; index++) {
        place(host, node, kids[index] = create(inst, views[index]!, node), null)
      }
      rec.kids = kids
    }
  } else if (views.length === 0) {
    const from = kept
    for (let index = 0; index < olds.length; index++) {
      release(inst, olds[index]!)
    }
    if (host.clear !== undefined && kept === from) host.clear(node)
    else {for (let index = 0; index < olds.length; index++) {
        unplace(host, node, olds[index]!)
      }}
    rec.kids = undefined
  } else if (views.length === 1 && olds.length === 1) {
    const old = olds[0]!
    const next = views[0]!
    if (next._tag === "Text" && old.v._tag === "Text") {
      if (old.v.text !== next.text) host.setText(old.node, next.text)
      old.v = next
    } else if (
      next._tag === "Element" && old.v !== next && pairs(old.v, next)
    ) {
      patchElement(inst, old, old.v as View.Element<any, any>, next)
    } else olds[0] = patch(inst, old, next)
  } else rec.kids = patchList(inst, node, olds, views, null, true)
  // After the children, so a select's value wins over its options'.
  if (
    prev.props !== view.props ||
    (host.controlled !== undefined && view.props !== View.noFields)
  ) {
    patchProps(host, node, prev.props, view.props)
  }
  const mount = view.mount as unknown as Attachable | undefined
  const was = prev.mount as unknown as Attachable | undefined
  if (mount !== was) {
    if (mount === undefined) {
      inst.live--
      was!["~detach"](rec)
    } else {
      if (was === undefined) inst.live++
      mount["~attach"](rec)
    }
  }
}

const owned = (
  inst: Instance,
  view: View.Element<any, any>,
  layers: ReadonlyArray<View.Owned>
): View.Element<any, any> => (layers[0]!.owner as Instance).component["~owned"]!(inst, view)

const keyOf = (view: View.Node<any, any>): unknown =>
  view._tag === "Element"
    ? view.elementKey
    : view._tag === "Child"
    ? (view.key === "" ? view.component : view.key)
    : undefined

const patchList = (
  inst: Instance,
  parent: unknown,
  olds: Array<Rec>,
  views: ReadonlyArray<View.Node<any, any>>,
  after: unknown,
  whole?: boolean
): Array<Rec> => {
  const host = inst.tree.host
  let start = 0
  let oldEnd = olds.length - 1
  let end = views.length - 1
  let out: Array<Rec> = oldEnd === end ? olds : new Array(views.length)
  while (
    start <= oldEnd && start <= end && pairs(olds[start]!.v, views[start]!)
  ) {
    out[start] = patch(inst, olds[start]!, views[start]!)
    start++
  }
  if (out === olds) {
    if (start > end) return out
    out = new Array(views.length)
    for (let index = 0; index < start; index++) out[index] = olds[index]!
  }
  while (
    start <= oldEnd && start <= end &&
    pairs(olds[oldEnd]!.v, views[end]!)
  ) {
    oldEnd--
    end--
  }
  const count = end - start + 1
  const sources = count > 0 && start <= oldEnd
    ? new Int32Array(count)
    : undefined
  let byKey: Map<unknown, number> | undefined
  let same: Int32Array | undefined
  for (let index = sources === undefined ? -1 : end; index >= start; index--) {
    const key = keyOf(views[index]!)
    if (key === undefined) continue
    const next = (byKey ??= new Map()).get(key)
    if (next !== undefined) {
      ;(same ??= new Int32Array(count))[index - start] = next + 1
    }
    byKey.set(key, index)
  }
  let moved = false
  let last = 0
  let gone: Array<Rec> | undefined
  for (let index = start; index <= oldEnd; index++) {
    const old = olds[index]!
    const key = keyOf(old.v)
    let to = key !== undefined
      ? byKey?.get(key)
      : index <= end
      ? index
      : undefined
    while (
      to !== undefined &&
      (sources![to - start] !== 0 || !pairs(old.v, views[to]!))
    ) {
      const next = key === undefined || same === undefined
        ? 0
        : same[to - start]!
      to = next === 0 ? undefined : next - 1
    }
    if (to !== undefined) {
      sources![to - start] = index + 1
      if (to < last) moved = true
      else last = to
    } else (gone ??= []).push(old)
  }
  for (let index = start; index <= end; index++) {
    const source = sources === undefined ? 0 : sources[index - start]!
    out[index] = source === 0
      ? create(inst, views[index]!, parent)
      : patch(inst, olds[source - 1]!, views[index]!)
  }
  if (gone !== undefined) {
    if (whole && gone.length === olds.length && host.clear !== undefined) {
      const from = kept
      for (let index = 0; index < olds.length; index++) {
        release(inst, olds[index]!)
      }
      if (kept === from) host.clear(parent)
      else for (const old of olds) unplace(host, parent, old)
    } else for (const old of gone) remove(inst, parent, old)
  }
  for (let index = end + 1; index < views.length; index++) {
    out[index] = patch(
      inst,
      olds[index + olds.length - views.length]!,
      views[index]!
    )
  }
  if (!moved) {
    for (let index = start, from = start; index <= end + 1; index++) {
      if (
        index > end || (sources !== undefined && sources[index - start] !== 0)
      ) {
        const ref = index < views.length ? nodeOf(out[index]!) : after
        while (from < index) place(host, parent, out[from++]!, ref)
        from = index + 1
      }
    }
    return out
  }
  const stay = increasing(sources!)
  let at = stay.length - 1
  let ref = end + 1 < views.length ? nodeOf(out[end + 1]!) : after
  for (let offset = count - 1; offset >= 0; offset--) {
    const index = start + offset
    if (sources![offset] !== 0 && at >= 0 && stay[at] === offset) at--
    else place(host, parent, out[index]!, ref)
    ref = nodeOf(out[index]!)
  }
  return out
}

const increasing = (sources: Int32Array): Array<number> => {
  const before = new Int32Array(sources.length)
  const run: Array<number> = []
  for (let index = 0; index < sources.length; index++) {
    const value = sources[index]!
    if (value === 0) continue
    let low = 0
    let high = run.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (sources[run[mid]!]! < value) low = mid + 1
      else high = mid
    }
    before[index] = low > 0 ? run[low - 1]! : -1
    run[low] = index
  }
  for (let index = run.length - 1, at = run[index]; index >= 0; index--) {
    run[index] = at!
    at = before[at!]
  }
  return run
}

/** @internal */
export interface Root {
  readonly instance: Instance
  readonly send: (message: unknown, source?: unknown) => void
  readonly setProps: (props: unknown) => void
  readonly close: () => void
}

/** @internal */
export interface Options {
  readonly report: Tree["report"]
  readonly slow?: Slow | undefined
  readonly path?: string | undefined
  readonly context?: Context.Context<any> | undefined
  readonly log?: Recorder | undefined
  readonly fallback?: Tree["fallback"]
  readonly init?: Tree["init"] | undefined
  readonly onEmit?: Tree["onEmit"]
  readonly onCache?: Tree["onCache"]
  readonly schedule?: Tree["schedule"] | undefined
  readonly follow?: Tree["follow"] | undefined
  readonly apart?: Tree["apart"] | undefined
  readonly origin?: Tree["origin"] | undefined
  readonly under?: Tree["under"] | undefined
  /** Keeps the mount's entry open, for the host to `leave` once it is wired. */
  readonly unwired?: boolean | undefined
}

const initOf = (inst: Instance): Next => inst.component.init(inst.props)

/** @internal */
export const mount = (
  component: Runnable,
  props: unknown,
  container: unknown,
  host: Host,
  options: Options
): Root => {
  // The first mount is timed as one flush, from its first `init`.
  const from = options.slow?.flush && options.slow.now()
  const tree: Tree = {
    ...options,
    host,
    init: options.init ?? initOf,
    // Wrapped: called as the tree's method, the browser's `queueMicrotask` throws "Illegal invocation".
    schedule: options.schedule ?? ((task) => queueMicrotask(task)),
    dirty: [],
    scheduled: true,
    flushing: true,
    closed: false,
    entered: 1,
    starts: []
  }
  tree.transitions = host.transitions?.(tree)
  const ctx: Context.Context<any> = options.context ??
    (Context.empty() as Context.Context<any>)
  const env: Env = { ctx, cause: undefined, waiting: [] }
  const instance = new Instance(
    tree,
    component,
    undefined,
    undefined,
    props,
    env
  )
  instance.named = options.path
  if (start(instance, container) === undefined) {
    instance.rendered = stand(instance, instance.failure!, container)
  }
  place(host, container, instance.rendered!, null)
  flush(tree, from)
  if (options.unwired !== true) leave(tree)
  return {
    instance,
    send: (message, source) => send(instance, message, source),
    setProps: (props) => {
      if (applyProps(instance, props)) markDirty(instance)
    },
    close: () => {
      if (tree.closed) return
      tree.closed = true
      close(instance)
      unplace(host, container, instance.rendered!)
      host.commit?.()
    }
  }
}
