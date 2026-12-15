import type * as Cause from "../../Cause.ts"
import * as Effect from "../../Effect.ts"
import * as Exit from "../../Exit.ts"
import type * as Fiber from "../../Fiber.ts"
import type * as SchemaIssue from "../../SchemaIssue.ts"
import type * as Command from "../Command.ts"
import type * as Component from "../Component.ts"
import type * as View from "../View.ts"
import { runCodec } from "./codecRun.ts"
import * as Kernel from "./kernel.ts"
import * as lazy from "./lazy.ts"
import { segment } from "./paths.ts"
import type * as componentQueries from "./queries.ts"
import * as queryCore from "./queryCore.ts"
import type * as services from "./services.ts"
import { restored as release } from "./sharedRun.ts"
import { type Decoded, decodePage, encodePage, stateCodecOf } from "./stateCodec.ts"

/** @internal */
export type Saved = Record<string, unknown>

interface Held {
  readonly owner: Kernel.Instance
  readonly rec: Kernel.Rec
  readonly path: string
  readonly under: string | undefined
  readonly saved: Saved
  /** What the child runs: its loaded module or the implementation of its feature. */
  readonly component: unknown
}

/** @internal */
export interface Options {
  readonly entry: () => Saved | undefined
  readonly restore: (path: string) => services.PageState | undefined
  readonly onEncodeFailure?:
    | ((inst: Kernel.Instance, cause: Cause.Cause<SchemaIssue.Issue>) => void)
    | undefined
  readonly onAsyncEncode?:
    | ((inst: Kernel.Instance) => boolean)
    | undefined
  readonly onRestoreThrow?:
    | ((inst: Kernel.Instance, error: unknown) => void)
    | undefined
  readonly onDecodeFailure?:
    | ((inst: Kernel.Instance, cause: Cause.Cause<SchemaIssue.Issue>) => void)
    | undefined
}

/** @internal */
export interface StateRestore {
  readonly snapshot: (inst: Kernel.Instance, out: Saved) => void
  readonly init: (
    inst: Kernel.Instance,
    first: Kernel.Next,
    adopted?: boolean
  ) => Kernel.Next
  readonly restored: (inst: Kernel.Instance) => boolean
  readonly hold: NonNullable<Kernel.Host["hold"]>
  readonly holding: () => boolean
  readonly heldFor: (
    owner: Kernel.Instance,
    rec: Kernel.Rec,
    path: string,
    found: services.PageState,
    component: unknown
  ) => () => void
  readonly clear: () => void
  readonly watch: (tree: Kernel.Instance["tree"]) => void
}

/** @internal */
export const childrenOf = (
  rec: Kernel.Rec | undefined,
  out: Array<Kernel.Instance> = []
): Array<Kernel.Instance> => {
  if (rec === undefined) return out
  const kids = rec.kids
  if (kids !== undefined) { for (const kid of kids) childrenOf(kid, out) }
  else if (rec.v._tag === "Child" && !rec.inst.closed) out.push(rec.inst)
  return out
}

/** @internal */
export const pageAt = (
  from: Saved,
  path: string
): services.PageState | undefined =>
  from[path] === undefined ? undefined : {
    state: from[path],
    reported: (from["~reported"] as Saved | undefined)?.[path]
  }

/** @internal */
export const restoreQueries = (
  inst: Kernel.Instance,
  results: componentQueries.Results | undefined
): componentQueries.Results | undefined => {
  const bound = queryCore.boundOf(inst.component as unknown as Component.Any)
  if (bound === undefined || results === undefined) return results
  const loaded = queryCore.loaded!
  const seeds: Array<unknown> = []
  const out: Record<string, unknown> = {}
  for (const entry of bound.entries) {
    const snapshot = results[entry.name]
    if (entry.keyed) {
      const map = loaded.snapshotMapData(snapshot)
      const kept: Array<unknown> = []
      for (const one of map?.entries.values() ?? []) {
        if (loaded.snapshotData(one)!.patched) continue
        seeds.push(one)
        kept.push(one)
      }
      out[entry.name] = map !== undefined && kept.length === map.entries.size
        ? snapshot
        : bound.snapshotMany(entry, kept as never)
      continue
    }
    const data = loaded.snapshotData(snapshot)
    if (data !== undefined && !data.patched) {
      seeds.push(snapshot)
      out[entry.name] = snapshot
    } else out[entry.name] = bound.empty[entry.name]
  }
  loaded.run.seed(inst, seeds)
  return out
}

/** `results` with each `restore: false` entry emptied. */
const savedResults = (
  component: Component.Any,
  results: componentQueries.Results | undefined
): componentQueries.Results | undefined => {
  const unsaved = queryCore.boundOf(component)?.unsaved
  return unsaved && results ? { ...results, ...unsaved } : results
}

/** @internal */
export const make = (options: Options): StateRestore => {
  const {
    entry,
    onAsyncEncode,
    onDecodeFailure,
    onEncodeFailure,
    onRestoreThrow,
    restore: restoreAt
  } = options
  const restored = new WeakSet<Kernel.Instance>()
  const write = (
    inst: Kernel.Instance,
    out: Saved,
    exit: Exit.Exit<services.PageState, SchemaIssue.Issue>
  ) => {
    if (Exit.isSuccess(exit)) {
      out[inst.path] = exit.value.state
      if (exit.value.reported !== undefined) {
        ;((out["~reported"] ??= {}) as Saved)[inst.path] = exit.value.reported
      }
      return
    }
    onEncodeFailure?.(inst, exit.cause)
  }
  const settle = (
    inst: Kernel.Instance,
    out: Saved,
    encoded:
      | Exit.Exit<services.PageState, SchemaIssue.Issue>
      | Fiber.Fiber<services.PageState, SchemaIssue.Issue>
  ) => {
    if (Exit.isExit(encoded)) return write(inst, out, encoded)
    if (onAsyncEncode?.(inst) !== false) {
      encoded.addObserver((exit) => write(inst, out, exit))
    }
  }
  const save = (inst: Kernel.Instance, out: Saved) => {
    const component = inst.component as unknown as Component.Any
    const restore = component.definition.restore
    if (restore === false) return
    let model = inst.model
    if (restore !== undefined) {
      try {
        model = restore(inst.model, inst.props)
      } catch (error) {
        onRestoreThrow?.(inst, error)
        return
      }
    }
    settle(
      inst,
      out,
      runCodec(
        encodePage(
          component,
          model,
          savedResults(component, inst.results as never),
          inst.owning?.collected
        )
      )
    )
  }
  const visit = (inst: Kernel.Instance, out: Saved) => {
    queryCore.loaded?.run.drain(inst)
    if (inst.closed || inst.failure !== undefined) return
    save(inst, out)
    if (inst.env.ctx === undefined && inst.env.cause === undefined) return
    for (const held of waitingFor.values()) {
      if (held.owner === inst) keepHeld(held, out)
    }
    for (const child of childrenOf(inst.rendered)) visit(child, out)
    for (const child of Kernel.unplaced(inst)) visit(child, out)
  }
  const waitingFor = new Map<Kernel.Rec, Held>()
  // Restored owners keep their saved reports while a child that may read them still decodes its state.
  let owners: Array<Kernel.Instance> = []
  // Match sharedRun's owner lookup: a reader in slot content is placed outside its saved path.
  const below = (owner: Kernel.Instance, held: Held) => {
    const prefix = owner.path + "/"
    const within = (slot: string | undefined) => slot !== undefined && (slot + "/").startsWith(prefix)
    if (held.path.startsWith(prefix) || within(held.under)) return true
    for (let at: Kernel.Instance | undefined = held.owner; at; at = at.parent) {
      if (within(at.under)) return true
    }
    return false
  }
  const releaseOwners = () => {
    owners = owners.filter((owner) => {
      for (const held of waitingFor.values()) {
        if (!owner.closed && below(owner, held)) return true
      }
      release(owner)
      return false
    })
  }
  const keepHeld = (held: Held, to: Saved) => {
    const { path, saved } = held
    const reported = saved["~reported"] as Saved | undefined
    for (const key in saved) {
      if (key === path || key[0] === "~") continue
      to[key] = saved[key]
      if (reported?.[key] !== undefined) {
        ;((to["~reported"] ??= {}) as Saved)[key] = reported[key]
      }
    }
    const component = lazy.componentOf(held.component)
    if (component === undefined) return
    const restore = component.definition.restore
    const state = saved[path]
    if (state === undefined || restore === false) return
    const found = { state, reported: reported?.[path] }
    const inst = { path, component } as unknown as Kernel.Instance
    if (restore === undefined) return write(inst, to, Exit.succeed(found))
    const codec = stateCodecOf(component)
    settle(
      inst,
      to,
      runCodec(
        Effect.flatMapEager(codec.decode(state), (decoded) =>
          Effect.mapEager(
            codec.encode(
              restore(decoded.model, (held.rec.v as View.Child<any, any>).props),
              savedResults(component, decoded.results)
            ),
            (state) => ({ state, reported: found.reported })
          ))
      ) as never
    )
  }
  const heldFor: StateRestore["heldFor"] = (owner, rec, path, found, component) => {
    waitingFor.set(rec, {
      owner,
      rec,
      path,
      component,
      under: undefined,
      saved: { [path]: found.state, "~reported": { [path]: found.reported } }
    })
    return () => {
      waitingFor.delete(rec)
      releaseOwners()
    }
  }
  const taken = new Map<
    string,
    readonly [services.PageState, Exit.Exit<Decoded, SchemaIssue.Issue>]
  >()
  const hold: StateRestore["hold"] = (owner, rec, at, resolved) => {
    const view = rec.v as View.Child<any, any>
    const component = resolved as unknown as Component.Any
    if (lazy.isLazy(component) || component.definition?.restore === false) {
      return false
    }
    const path = (at || owner.path) + "/" + segment(view)
    return later(owner, rec, path, at, component, () => Kernel.settle(owner, rec, at)) !== undefined
  }
  // Holds the child at `path` while its saved state decodes, then runs `go` with it taken.
  // Returns what lets it go first, or `undefined` when it doesn't wait.
  const later = (
    owner: Kernel.Instance,
    rec: Kernel.Rec,
    path: string,
    at: string | undefined,
    component: Component.Any,
    go: () => void
  ): (() => void) | undefined => {
    if (taken.has(path)) return undefined
    const found = restoreAt(path)
    if (found === undefined) return undefined
    const decoded = runCodec(
      decodePage(component, found.state, found.reported)
    )
    if (Exit.isExit(decoded)) {
      taken.set(path, [found, decoded])
      return undefined
    }
    const current = entry()
    const saved: Saved = { [path]: found.state }
    for (const key in current) {
      if (key.startsWith(path + "/")) saved[key] = current[key]
    }
    saved["~reported"] = {
      ...current?.["~reported"] as Saved | undefined,
      [path]: found.reported
    }
    waitingFor.set(rec, { owner, rec, path, under: at, saved, component })
    let live = true
    decoded.addObserver((exit) => {
      const tree = owner.tree
      tree.schedule(() => {
        if (!live) return
        live = false
        waitingFor.delete(rec)
        taken.set(path, [found, exit])
        go()
        taken.delete(path)
        Kernel.flush(tree)
        releaseOwners()
      })
    })
    return () => {
      if (!live) return
      live = false
      waitingFor.delete(rec)
      releaseOwners()
      decoded.interruptUnsafe()
    }
  }
  return {
    snapshot: visit,
    init: (inst, first, adopted) => {
      const component = inst.component as unknown as Component.Any
      const held = taken.get(inst.path)
      taken.delete(inst.path)
      if (adopted === true || component.definition.restore === false) {
        return first
      }
      const found = held !== undefined ? held[0] : restoreAt(inst.path)
      if (found === undefined) return first
      const exit = held?.[1] ?? Effect.runSyncExit(
        decodePage(component, found.state, found.reported)
      )
      if (Exit.isFailure(exit)) {
        onDecodeFailure?.(inst, exit.cause)
        return first
      }
      restored.add(inst)
      inst.results = restoreQueries(inst, exit.value.results)
      if (exit.value.collected !== undefined) {
        inst.owning = { collected: exit.value.collected, held: true }
        owners.push(inst)
        // Its readers render in this pass, so whether one waits is known once it ends.
        inst.tree.schedule(releaseOwners)
      }
      return {
        model: exit.value.model,
        commands: first.commands.filter((command) => !(command as Command.Data).skipOnRestore),
        events: [],
        lists: first.lists,
        sends: first.sends
      }
    },
    restored: (inst) => restored.has(inst),
    hold,
    holding: () => {
      // Ignore replaced or closed children, as in `Kernel.settle`.
      for (const { owner, rec } of waitingFor.values()) {
        if (rec.inst === owner && !owner.closed) return true
      }
      return false
    },
    heldFor,
    clear: () => taken.clear(),
    watch: (tree) => {
      // A bound child whose saved state decodes later starts once it has.
      const defer = tree.defer
      tree.defer = (owner, rec, path, resolved, go) => {
        const component = resolved as unknown as Component.Any
        const outer = defer?.(owner, rec, path, resolved, go)
        if (outer !== undefined || lazy.isLazy(component) || component.definition.restore === false) return outer
        return later(owner, rec, path, undefined, component, go)
      }
    }
  }
}
