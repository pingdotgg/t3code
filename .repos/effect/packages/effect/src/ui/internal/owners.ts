/**
 * Which instance of a mounted root owns a host node: the walk behind
 * `Renderer.instanceAt` and `BrowserHost.instancesAt`.
 *
 * @internal
 */
import type * as View from "../View.ts"
import type * as Kernel from "./kernel.ts"
import type * as runtime from "./runtime.ts"

/**
 * Live mount counts by container within one host's node space, so a lookup
 * leaves a nested root's nodes to that root.
 *
 * @internal
 */
export type Mounts = Map<unknown, number>

/** The DOM's space, shared by `Renderer.mount` and `BrowserHost.mount`. @internal */
export const dom: Mounts = new Map()

const spaces = new WeakMap<object, Mounts>()

/** @internal */
export const mountsOf = (host: object): Mounts => {
  let mounts = spaces.get(host)
  if (mounts === undefined) spaces.set(host, mounts = new Map())
  return mounts
}

/** Adds `by` to the live mounts in `container`. @internal */
export const count = (mounts: Mounts, container: unknown, by: 1 | -1) => {
  const live = (mounts.get(container) ?? 0) + by
  if (live === 0) mounts.delete(container)
  else mounts.set(container, live)
}

/**
 * Returns a lookup of the instance of `root` that owns a node. Calls share
 * an index of each sibling list. `exclude` rejects nodes that mustn't fall
 * back to a rendered ancestor's owner.
 *
 * @internal
 */
export const lookup = (
  root: runtime.Root,
  exclude?: (node: unknown) => boolean
): (node: unknown) => runtime.Instance | undefined => {
  const inst = root.instance as unknown as Kernel.Instance
  const parentOf: (node: unknown) => unknown = inst.tree.host.parentOf
  const levels = new Map<unknown, Map<unknown, Kernel.Rec>>()
  const level = (recs: Kernel.Rec | ReadonlyArray<Kernel.Rec>) => {
    let byNode = levels.get(recs)
    if (byNode === undefined) {
      levels.set(recs, byNode = new Map())
      byNodeOf(recs, byNode)
    }
    return byNode
  }
  return (node) => {
    if (inst.closed || inst.rendered === undefined) return undefined
    const path: Array<unknown> = []
    for (let at = node; at !== root.container; at = parentOf(at)) {
      if (at == null) return undefined
      path.push(at)
    }
    let found: Kernel.Rec | undefined
    let depth = -1
    for (
      let recs: Kernel.Rec | ReadonlyArray<Kernel.Rec> | undefined = inst.rendered;
      recs !== undefined;
      recs = found!.kids
    ) {
      const byNode = level(recs)
      const hit = path.findIndex((at) => byNode.has(at))
      if (hit < 0) break
      found = byNode.get(path[depth = hit])!
    }
    if (found === undefined) return undefined
    // Another root's nodes don't fall back to this root's elements.
    for (let i = 0; i < depth; i++) {
      if (exclude?.(path[i]) || root.mounts.has(path[i + 1])) return undefined
    }
    // Composed parts each add a layer; the outermost owner is the one the view used.
    const layers = (found.v as View.Element<any, any>).owned
    return (layers?.length
      ? layers.reduce(
        (outer, layer) => layer.owner.path.length < outer.path.length ? layer.owner : outer,
        layers[0]!.owner
      )
      : found.inst) as unknown as runtime.Instance
  }
}

const byNodeOf = (
  recs: Kernel.Rec | ReadonlyArray<Kernel.Rec>,
  byNode: Map<unknown, Kernel.Rec>
): void => {
  for (const rec of Array.isArray(recs) ? recs : [recs as Kernel.Rec]) {
    const inner = rec.kids ?? rec.inst?.rendered
    if (rec.node !== undefined) byNode.set(rec.node, rec)
    else if (inner !== undefined) byNodeOf(inner, byNode)
  }
}
