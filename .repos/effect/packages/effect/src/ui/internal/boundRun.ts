/**
 * Children a component binds with `children`: each starts with its parent,
 * follows the parent's Model, and is drawn only where the parent's view
 * places it. Reached only from `Component.child` and `Component.childMany`,
 * so an app that binds no child doesn't bundle it.
 *
 * @internal
 */
import * as Cause from "../../Cause.ts"
import * as Context from "../../Context.ts"
import { TypeId as FeatureId } from "../Feature.ts"
import * as View from "../View.ts"
import * as childView from "./child.ts"
import * as Kernel from "./kernel.ts"
import * as lazy from "./lazy.ts"
import { segment } from "./paths.ts"

type Inst = Kernel.Instance
type Rec = Kernel.Rec

interface Entry extends Kernel.BoundEntry {
  inst: Inst | undefined
  placed: Rec | undefined
  /** Whether it waits for its module, its state or its Layer. */
  waiting: boolean
  /** Whether it waits for its module or its state, so a placement can keep the server's nodes. */
  holds: boolean
  /** Whether this binding attempted a load; rebinding allows another attempt. */
  loaded: boolean
  /**
   * Stops following its lazy module, which can load in another placement
   * after it failed here, or lets go of the state it waits for.
   */
  unwatch: (() => void) | undefined
}

interface State extends Kernel.Bound {
  readonly entries: Map<string, Entry>
  syncing: boolean
  again: boolean
  /** Unplaced in this flush, so their nodes go when it ends, unless placed again. */
  readonly leaving: Array<Entry>
  /** Left by a placement that moved, which must be gone when the flush ends. */
  readonly vacated: Array<Rec>
  due: boolean
}

interface Options extends childView.Options {
  readonly keys?: Iterable<string>
}

const blankView = View.text("")

const placed = (view: View.Child<any, any>, options: childView.Options | undefined): View.Child<any, any> =>
  options === undefined ? view : { ...view, fallback: options.fallback, slots: options.slots }

abstract class Binding {
  readonly component: any
  readonly options: Options
  constructor(component: unknown, options: Options) {
    this.component = component
    this.options = options
  }
  "~run"(inst: Inst, record: Kernel.Bindings): void {
    run(inst, record)
  }
}

class One extends Binding {
  made: View.Child<any, any> | undefined
  view(): View.Child<any, any> {
    return this.made ??= childView.make(this.component, this.options, placing)
  }
  readonly place = (options?: childView.Options): View.Child<any, any> => placed(this.view(), options)
}

class Many extends Binding {
  readonly made = new Map<string, View.Child<any, any>>()
  bound: ReadonlySet<string> | undefined
  /** The keys it binds, read once, as `keys` can be an iterator. */
  keys(): ReadonlySet<string> {
    return this.bound ??= new Set(this.options.keys)
  }
  view(key: string): View.Child<any, any> {
    let view = this.made.get(key)
    if (view === undefined) {
      const { onEmit, onFailure, props } = this.options as any
      view = childView.make(this.component, {
        key,
        props: props?.(key),
        onEmit: onEmit === undefined
          ? undefined
          : typeof onEmit === "function"
          ? (event: any) => onEmit(event, key)
          : (event: any) => onEmit[event._tag](event, key),
        onFailure: onFailure && ((failure) => onFailure(failure, key))
      }, placing)
      this.made.set(key, view)
    }
    return view
  }
  readonly place = (key: string, options?: childView.Options): View.Child<any, any> | null =>
    this.keys().has(key) ? placed(this.view(key), options) : null
}

/** @internal */
export const child = (component: unknown, options: object): unknown => new One(component, options)

/** @internal */
export const childMany = (component: unknown, options: object): unknown => new Many(component, options)

const stateOf = (inst: Inst): State => {
  let state = inst.bound as State | undefined
  if (state === undefined) {
    const made: State = state = {
      run,
      clear: () => {
        for (const entry of made.entries.values()) end(entry)
        made.entries.clear()
      },
      record: {},
      placers: undefined,
      entries: new Map(),
      syncing: false,
      again: false,
      leaving: [],
      vacated: [],
      due: false
    }
    inst.bound = made
    ;(inst.closers ??= []).push(made.clear)
  }
  return state
}

const run = (inst: Inst, record: Kernel.Bindings): void => {
  const state = stateOf(inst)
  if (state.record !== record) {
    state.record = record
    state.placers = undefined
  }
  // A child that emits while it starts syncs the parent again.
  if (state.syncing) {
    state.again = true
    return
  }
  state.syncing = true
  try {
    do {
      state.again = false
      diff(inst, state)
    } while (state.again && !inst.closed)
  } catch (error) {
    Kernel.fail(inst, "update", Cause.die(error))
  } finally {
    state.syncing = false
  }
}

/**
 * Calls `f` with each child `record` binds, its binding's name, and whether
 * that binding is a `childMany`.
 *
 * @internal
 */
export const each = (
  record: Kernel.Bindings,
  f: (view: View.Child<any, any>, name: string, many: boolean) => void
): void => {
  for (const name in record) {
    const binding = record[name]
    if (binding instanceof Many) {
      for (const key of binding.keys()) f(binding.view(key), name, true)
    } else if (binding instanceof One) f(binding.view(), name, false)
  }
}

const diff = (inst: Inst, state: State): void => {
  const seen = new Set<string>()
  each(state.record, (view) => {
    if (!inst.closed) visit(inst, state, seen, view)
  })
  if (inst.closed) return
  for (const [name, entry] of state.entries) {
    if (seen.has(name)) continue
    state.entries.delete(name)
    end(entry)
  }
}

const visit = (inst: Inst, state: State, seen: Set<string>, view: View.Child<any, any>): void => {
  const name = segment(view)
  if (seen.has(name)) throw new Error(inst.path + " binds " + name + " twice")
  seen.add(name)
  let entry = state.entries.get(name)
  if (entry !== undefined && (entry.home.v as View.Child<any, any>).component !== view.component) {
    state.entries.delete(name)
    end(entry)
    entry = undefined
  }
  if (entry === undefined) {
    entry = {
      inst: undefined,
      placed: undefined,
      home: new Kernel.Rec(view, undefined, undefined, inst),
      waiting: false,
      holds: false,
      loaded: false,
      unwatch: undefined
    }
    state.entries.set(name, entry)
    return start(inst, state, entry)
  }
  const home = entry.home
  home.v = view
  const child = entry.inst
  if (child === undefined) return start(inst, state, entry)
  const at = child.at!
  if (at !== home) {
    at.v = { ...at.v as View.Child<any, any>, props: view.props, onEmit: view.onEmit, onFailure: view.onFailure }
  }
  if (Kernel.applyProps(child, view.props) && child.rendered !== undefined) Kernel.markDirty(child)
}

const start = (owner: Inst, state: State, entry: Entry): void => {
  if (entry.waiting) return
  const view = entry.home.v as View.Child<any, any>
  let component = view.component as any
  let env = owner.env
  const tree = owner.tree
  const again = () => {
    entry.waiting = false
    if (owner.closed || state.entries.get(segment(view)) !== entry) return
    run(owner, state.record)
    const placed = entry.placed
    // A second wait, such as state decoding after a module loads, must keep the server nodes.
    if (entry.waiting) return
    // Unplaced children also wake the tree so server rendering can detect completion.
    if (entry.inst !== undefined || placed === undefined) return Kernel.wake(tree)
    // A placement that can't start shows the failure, in place of any server nodes it holds.
    entry.holds = false
    show(owner, placed)
  }
  const resumed = () => {
    entry.unwatch = undefined
    again()
  }
  // Whether the tree holds it back, as while its served state decodes.
  const defer = (component: any): boolean => {
    const release = tree.defer?.(owner, entry.home, owner.path + "/" + segment(view), component, resumed)
    if (release === undefined) return false
    entry.unwatch?.()
    entry.unwatch = release
    entry.waiting = entry.holds = true
    return true
  }
  if (lazy.isLazy(component)) {
    component = lazy.componentOf(component)
    if (component === undefined) {
      if (entry.loaded) {
        // Failed: a retry in another placement starts it.
        entry.unwatch ??= lazy.watch(view.component as any, again)
        return
      }
      entry.loaded = true
      // Hydration loads it along with its served state.
      if (defer(view.component)) return
      entry.waiting = entry.holds = true
      // Each settle, so a load another placement retries reaches this one too.
      entry.unwatch = lazy.watch(view.component as any, again)
      ;(view.component as any).preload()
      return
    }
  }
  if (FeatureId in component) {
    const ctx = env.ctx
    if (ctx === undefined) {
      if (env.cause !== undefined) return
      entry.waiting = true
      env.waiting.push(again)
      return
    }
    const found = Context.getOrUndefined(ctx, component) as any
    if (found === undefined) {
      throw new Error(owner.path + ": nothing provides " + component.key)
    }
    component = found.component
    env = { ctx: Context.merge(ctx, found.context), cause: undefined, waiting: [] }
  }
  if (defer(component)) return
  entry.holds = false
  entry.unwatch?.()
  entry.unwatch = undefined
  entry.inst = Kernel.bindChild(owner, entry.home, component, env)
  if (entry.placed !== undefined) show(owner, entry.placed)
}

// Draws `placed` again, with what its child shows now, and the server's nodes it holds.
const show = (owner: Inst, placed: Rec): void => {
  const tree = owner.tree
  const go = () => Kernel.settle(owner, placed, undefined)
  if (tree.resumePlace === undefined) go()
  else tree.resumePlace(placed, go)
  Kernel.wake(tree)
}

const end = (entry: Entry): void => {
  entry.unwatch?.()
  if (entry.inst !== undefined) Kernel.close(entry.inst)
}

// Checked when the flush ends: nodes of a child unplaced in it go, and a placement left behind is a second one.
const due = (owner: Inst, state: State): void => {
  if (state.due) return
  state.due = true
  const tree = owner.tree
  ;(tree.committing ??= []).push(() => {
    state.due = false
    for (const entry of state.leaving.splice(0)) {
      if (entry.placed === undefined && entry.inst!.rendered !== undefined) drop(entry.inst!)
    }
    for (const rec of state.vacated.splice(0)) {
      if (rec.inst === owner && !owner.closed) {
        Kernel.fail(
          owner,
          "view",
          Cause.die(new Error(owner.path + " places " + segment(rec.v as View.Child<any, any>) + " twice"))
        )
      }
    }
  })
  Kernel.wake(tree)
}

const drop = (child: Inst): void => {
  const rendered = child.rendered!
  const tree = child.tree
  child.rendered = undefined
  if (!child.closed) Kernel.release(child, rendered)
  for (const node of Kernel.nodesOf(rendered, [])) {
    const parent = tree.host.parentOf(node)
    if (parent != null) tree.host.remove(parent, node)
  }
  if (child.closed) return
  tree.log?.(child, { _tag: "Unplaced" })
  tree.drawn?.(child, false)
}

const vacate = (owner: Inst, state: State, old: Rec): void => {
  const host = owner.tree.host
  const blank = Kernel.create(owner, blankView)
  const first = Kernel.nodeOf(old)
  const parent = host.parentOf(first)
  if (parent != null) host.insert(parent, blank.node, first)
  const kids = old.kids
  if (kids !== undefined) {
    if (parent != null) Kernel.unplace(host, parent, old)
    for (let index = kids.length - 1; index >= 0; index--) Kernel.release(owner, kids[index]!)
  }
  if (old.inst !== owner) owner.live++
  old.kids = [blank]
  old.inst = owner
  state.vacated.push(old)
  due(owner, state)
}

const placing: Kernel.Placing = {
  mount(owner, rec, parent) {
    const view = rec.v as View.Child<any, any>
    const state = owner.bound as State | undefined
    const entry = state?.entries.get(segment(view))
    if (entry === undefined) {
      rec.inst = owner
      owner.live++
      rec.kids = [Kernel.create(owner, blankView)]
      return Kernel.failLater(owner, new Error(owner.path + " places " + segment(view) + ", which it doesn't bind"))
    }
    if (entry.placed !== undefined && entry.placed !== rec) vacate(owner, state!, entry.placed)
    entry.placed = rec
    const child = entry.inst
    if (child === undefined) {
      rec.inst = owner
      owner.live++
      rec.kids = [
        entry.holds && owner.tree.holdPlace?.(owner, rec, owner.path + "/" + segment(view))
          ? Kernel.placeholder(owner)
          : Kernel.showFallback(owner, view, Kernel.causeOf(owner, view), parent)
      ]
      return
    }
    rec.inst = child
    ;(child as { at: Rec }).at = rec
    if (child.closed) {
      rec.kids = [Kernel.stand(child, child.failure!, parent)]
      return
    }
    if (child.rendered !== undefined) {
      // Still drawn: unplaced earlier in this flush, its nodes move here if the host can take them as they are.
      const fits = owner.tree.host.fits
      if (
        fits === undefined || parent === undefined ||
        Kernel.nodesOf(child.rendered, []).every((node) => fits(parent, node))
      ) {
        Kernel.patchChild(owner, rec, view)
        return
      }
      drop(child)
    }
    if (Kernel.paint(child, parent) === undefined) {
      rec.kids = [Kernel.stand(child, child.failure!, parent)]
      return
    }
    const tree = owner.tree
    tree.log?.(child, { _tag: "Placed" })
    tree.drawn?.(child, true)
  },
  patch(inst, old, view) {
    const entry = (inst.bound as State | undefined)?.entries.get(segment(view))
    if (entry !== undefined && entry.placed === old) return undefined
    // Left by a placement earlier in this render: placed twice.
    if (old.inst === inst && (inst.bound as State).vacated.includes(old)) {
      old.v = view
      return old
    }
    return Kernel.replace(inst, old, view)
  },
  release(owner, rec) {
    const state = owner.bound as State | undefined
    const entry = state?.entries.get(segment(rec.v as View.Child<any, any>))
    if (entry === undefined || entry.placed !== rec) return false
    entry.placed = undefined
    const child = rec.inst
    if (child === owner) return false
    ;(child as { at: Rec }).at = entry.home
    if (rec.kids !== undefined || owner.closed) return false
    // Kept from the caller's removal until the flush ends.
    rec.kids = []
    state!.leaving.push(entry)
    due(owner, state!)
    return true
  }
}
