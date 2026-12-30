/**
 * The entries of a reader's `reads` option, normalized: an owner alone is
 * short for `{ owner }`.
 *
 * @internal
 */
import * as Schema from "../../Schema.ts"
import type * as Component from "../Component.ts"

/** @internal */
export interface Read {
  /** The local name `h.reads`, `p.reads` and `$.reads` read the owner under. */
  readonly name: string
  /** The owner component or key, as `reads` names it. */
  readonly owner: Component.Shared.Owner
  /** What the runtime matches the owner by. */
  readonly key: Component.SharedKey.Any
  readonly optional: boolean
  readonly report:
    | ((
      model: unknown,
      props: unknown,
      id: Component.PartsHelper<never, unknown, any>["id"]
    ) => unknown)
    | undefined
  readonly onChange: ((value: unknown) => unknown) | undefined
}

/**
 * What the runtime matches an owner by: the key it adopts, else its definition. A key is its own.
 *
 * @internal
 */
export const keyOf = (
  owner: Component.Shared.Owner | Component.Definition.Any
): Component.SharedKey.Any => {
  const at = typeof owner === "function" ? owner.definition : owner
  return (at as Partial<Component.Definition.Any>).sharedKey ?? at
}

const none: ReadonlyArray<Read> = []
const cache = new WeakMap<object, ReadonlyArray<Read>>()

/**
 * A definition's `reads` entries, in order. `self` is the component `make` built from it, which an
 * entry for `"self"` names: `make` reads them first, and every later read is of the ones it kept.
 *
 * @internal
 */
export const readsOf = (
  definition: Component.Definition.Any,
  self?: Component.Any
): ReadonlyArray<Read> => {
  const declared = definition.reads
  if (declared === undefined) return none
  let reads = cache.get(declared)
  if (reads === undefined) {
    reads = Object.entries(declared).map(([name, entry]): Read => {
      const long: Exclude<Component.SharedRead, Component.Shared.Owner> = "owner" in entry ? entry : { owner: entry }
      const owner = long.owner === "self"
        ? self as unknown as Component.Headless.Any
        : long.owner
      return {
        name,
        owner,
        key: keyOf(owner),
        optional: long.optional === true,
        report: long.report as Read["report"],
        onChange: long.onChange as Read["onChange"]
      }
    })
    cache.set(declared, reads)
  }
  return reads
}

const missing = (name: string, read: Read): never => {
  throw new Error(
    `${name} reads the shared state of ${read.key.name}, and nothing supplies it: render it below a ${read.key.name}`
  )
}

const valueOf = (name: string, read: Read, lookup: Component.SharedLookup | undefined): unknown =>
  lookup !== undefined
    ? lookup(read.owner, read.optional)
    : read.optional
    ? undefined
    : missing(name, read)

/** @internal */
export const values = (
  name: string,
  reads: ReadonlyArray<Read>,
  lookup: Component.SharedLookup | undefined
): Component.SharedRecord => {
  const out: { [name: string]: unknown } = {}
  for (const read of reads) out[read.name] = valueOf(name, read, lookup)
  return out
}

/**
 * An owner's reports before any reader has reported.
 *
 * @internal
 */
export const noReports: ReadonlyArray<never> = []

const reportSchemas = new WeakMap<object, Schema.Codec<any, any>>()

/** @internal */
export const reportsSchemaOf = (
  definition: Component.Definition.Any
): Schema.Codec<ReadonlyArray<unknown>, any> => {
  const collects = definition.collects!
  let schema = reportSchemas.get(collects)
  if (schema === undefined) {
    reportSchemas.set(collects, schema = Schema.Array(collects.schema))
  }
  return schema
}

/**
 * What an owner shares, reading the owners above it through `lookup` and its readers' reports as `collected`.
 *
 * @internal
 */
export const ownerValue = (
  definition: Component.Definition.Any,
  model: unknown,
  props: unknown,
  lookup: Component.SharedLookup | undefined,
  collected: ReadonlyArray<unknown> = noReports
): unknown =>
  definition.shares!({
    model,
    props,
    reads: values(definition.name, readsOf(definition), lookup),
    collected
  })

/** @internal */
export const record = (
  component: Component.Any,
  lookup: Component.SharedLookup | undefined
): Component.SharedRecord | undefined => {
  const reads = readsOf(component.definition)
  return reads.length === 0
    ? undefined
    : values(component.definition.name, reads, lookup)
}

// Compare lazy records by identity to avoid invoking getters that may throw.
const deferred = new WeakSet<object>()

/**
 * Looks up each shared value on first access and caches it.
 *
 * @internal
 */
export const lazyValues = (
  name: string,
  reads: ReadonlyArray<Read>,
  lookup: Component.SharedLookup | undefined
): Component.SharedRecord => {
  const out = {}
  for (const read of reads) {
    let resolved = false
    let value: unknown
    Object.defineProperty(out, read.name, {
      enumerable: true,
      get: () => {
        if (!resolved) {
          value = valueOf(name, read, lookup)
          resolved = true
        }
        return value
      }
    })
  }
  if (reads.length > 0) deferred.add(out)
  return Object.freeze(out)
}

/**
 * Creates a shared record with lazy, cached lookups.
 *
 * @internal
 */
export const lazyRecord = (
  component: Component.Any,
  lookup: Component.SharedLookup
): Component.SharedRecord | undefined => {
  const reads = readsOf(component.definition)
  return reads.length === 0 ? undefined : lazyValues(component.definition.name, reads, lookup)
}

/**
 * Compares shared values by identity; owners retain values while `sharedEqual` holds.
 * Lazy records match only by record identity, without invoking their getters.
 *
 * @internal
 */
export const sameRecord = (a: Component.SharedRecord, b: Component.SharedRecord): boolean => {
  if (a === b) return true
  if (deferred.has(a) || deferred.has(b)) return false
  for (const name in b) if (a[name] !== b[name]) return false
  return true
}

/**
 * Throws for a definition whose `reads` gives one owner two `onChange`s: a reader gets one message per
 * round of an owner. Aliases of an owner with one `onChange` among them are fine. Throws too for an
 * entry for `"self"` that isn't optional, or in a component that shares nothing.
 *
 * @internal
 */
export const check = (definition: Component.Definition.Any): void => {
  const { name, reads: declared } = definition
  if (declared === undefined) return
  const handled = new Map<Component.SharedKey.Any, string>()
  for (const [key, entry] of Object.entries(declared)) {
    if (!("owner" in entry)) continue
    if (entry.owner === "self") {
      if (definition.shares === undefined) {
        throw new Error(
          `${name} reads its own kind under ${key}, so it must share state: add shares`
        )
      }
      if (entry.optional !== true) {
        throw new Error(
          `${name} reads its own kind under ${key}, and the outermost one has none above it: add optional: true`
        )
      }
    }
    if (entry.onChange === undefined) continue
    const owner = keyOf(entry.owner === "self" ? definition : entry.owner)
    const before = handled.get(owner)
    if (before !== undefined) {
      throw new Error(
        `${name} lists ${owner.name} under ${before} and ${key}, each with an onChange. A reader gets one message per change of an owner: keep one onChange.`
      )
    }
    handled.set(owner, key)
  }
}
