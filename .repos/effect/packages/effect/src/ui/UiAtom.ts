/**
 * Shares effect's Atoms with components, as owners of shared state.
 *
 * `share` turns an Atom into a `SharedKey`. A component lists it in `reads`
 * like any other owner and re-renders when the Atom changes. `set` and
 * `refresh` write it with a silent Command. The value comes from the reader's
 * `AtomRegistry`, where the Atom stays mounted while a reader is. `family`
 * does the same for an `Atom.family`, with each reader picking its member.
 *
 * **Example** (A counter whose count is an Atom)
 *
 * ```ts import.meta.vitest
 * import { Component, UiAtom, UiSchema } from "effect/ui"
 * import { Schema } from "effect"
 * import { Atom } from "effect/reactivity"
 *
 * const countAtom = Atom.make(0).pipe(Atom.keepAlive)
 * const Count = UiAtom.share(countAtom, { name: "Count", schema: Schema.Number })
 *
 * const Message = UiSchema.TaggedEnum({ ClickedIncrement: {} })
 *
 * // Requires `AtomRegistry`: provide `AtomRegistry.layer`, or one registry the app shares.
 * const Counter = Component.define({
 *   name: "Counter",
 *   model: Schema.Null,
 *   message: Message,
 *   reads: { count: Count }
 * }).make({
 *   init: () => null,
 *   update: ($) => $.run(Count.set($.reads.count + 1)),
 *   view: (h) =>
 *     h.el("button").on("click", Message.ClickedIncrement()).children(`count: ${h.reads.count}`)
 * })
 * ```
 *
 * @stability unstable
 * @since 4.2.0
 */
import * as Cause from "../Cause.ts"
import * as Context from "../Context.ts"
import * as Effect from "../Effect.ts"
import * as Atom from "../reactivity/Atom.ts"
import * as AtomRegistry from "../reactivity/AtomRegistry.ts"
import * as Schema from "../Schema.ts"
import * as Command from "./Command.ts"
import type * as Component from "./Component.ts"
import { follow } from "./internal/fork.ts"
import * as Kernel from "./internal/kernel.ts"
import { noop } from "./internal/noop.ts"
import { noReports } from "./internal/shared.ts"
import * as sharedRun from "./internal/sharedRun.ts"

/**
 * A silent Command that writes an Atom in the issuing component's
 * `AtomRegistry`.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type Write = Command.Issued<
  Component.Noop,
  AtomRegistry.AtomRegistry,
  Component.Noop,
  "Effect"
>

/**
 * An Atom shared with `share`: the `SharedKey` a reader lists in `reads`,
 * which requires `AtomRegistry` rather than an owner above.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Shared<in out Name extends string, in out A> extends
  Component.SharedKey<
    Name,
    A,
    never,
    never,
    AtomRegistry.AtomRegistry
  >
{
  readonly atom: Atom.Atom<A>
  /** Refreshes the Atom, as `AtomRegistry.refresh` does. The Command is `${name}.refresh`. */
  refresh(): Write
}

/**
 * A writable Atom shared with `share`, which `set` writes.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Writable<in out Name extends string, in out R, in out W> extends Shared<Name, R> {
  readonly atom: Atom.Writable<R, W>
  /** Writes `value` to the Atom, as `AtomRegistry.set` does. The Command is `${name}.set`. */
  set(value: W): Write
}

/**
 * Shares an Atom with the components that list it in `reads`.
 *
 * **Details**
 *
 * `name` names the owner in the log and in `Story`'s `shared` step, and
 * prefixes the Commands `${name}.set` and `${name}.refresh`. `schema`
 * encodes the value in a reader's `Update`. Without one, and always for the
 * `set` args (an Atom may take a different type from the one it reads),
 * values are encoded as `MessageLog.structural` does.
 *
 * There is no owner above the reader. A reader reads the `AtomRegistry` in
 * its own services, and `set` writes the issuer's, so subtrees given
 * different registries stay apart. While a Layer above the reader is still
 * building, the reader reads the registry above that Layer, then moves to the
 * Layer's once it is ready, re-rendering without `onChange`. It moves the
 * same way when its own keyed Layer is replaced. A reader fails when no ready
 * Layer provides a registry, or when the Atom throws as it's first read. The
 * Atom stays mounted from the first reader until the last one unmounts, so an
 * Atom without `Atom.keepAlive` or an idle TTL resets then.
 *
 * In a `Story` or `Scene`, give a reader the value with `.shared(Key, value)`.
 *
 * @stability unstable
 * @category constructors
 * @since 4.2.0
 */
export const share: {
  <const Name extends string, R, W>(
    atom: Atom.Writable<R, W>,
    options: {
      readonly name: Name
      readonly schema?: Schema.Codec<R, any> | undefined
    }
  ): Writable<Name, R, W>
  <const Name extends string, A>(
    atom: Atom.Atom<A>,
    options: {
      readonly name: Name
      readonly schema?: Schema.Codec<A, any> | undefined
    }
  ): Shared<Name, A>
} = (
  atom: Atom.Atom<any>,
  options: {
    readonly name: string
    readonly schema?: Schema.Codec<any, any> | undefined
  }
): any => {
  const name = options.name
  const Refresh = write(
    name + ".refresh",
    {},
    (registry) => registry.refresh(atom)
  )
  const key = keyFor(name, options.schema, () => atom)
  key.atom = atom
  key.refresh = () => Refresh.make()
  if (Atom.isWritable(atom)) {
    // `schema` encodes what the Atom reads, which it may not take, so the args are structural.
    const SetAtom = write(
      name + ".set",
      { value: Schema.Any },
      (registry, { value }) => registry.set(atom, value)
    )
    key.set = (value: unknown) => SetAtom.make({ value })
  }
  return key
}

/**
 * An `Atom.family` shared with `family`, whose readers each pick a member.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Family<in out Name extends string, in out Arg, in out A> extends
  Component.SharedKey<
    Name,
    A,
    never,
    never,
    AtomRegistry.AtomRegistry
  >,
  Component.SharedKey.Selecting<Arg>
{
  readonly family: (arg: Arg) => Atom.Atom<A>
  /** Refreshes the member for `arg`. The Command is `${name}.refresh`. */
  refresh(arg: Arg): Write
}

/**
 * A family of writable Atoms shared with `family`, which `set` writes.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface WritableFamily<
  in out Name extends string,
  in out Arg,
  in out R,
  in out W
> extends Family<Name, Arg, R> {
  readonly family: (arg: Arg) => Atom.Writable<R, W>
  /** Writes `value` to the member for `arg`. The Command is `${name}.set`. */
  set(arg: Arg, value: W): Write
}

/**
 * Shares an `Atom.family` as one key. Each reader reads the member that
 * `select(model, props)` in its `reads` entry returns the argument for.
 *
 * **Details**
 *
 * When a props change or an `update` makes `select` return another
 * argument, the reader moves to that member before it renders, in the same
 * flush. It stays mounted, keeps its Model, and gets no `onChange`. In the
 * `update` that changes the selection, `$.reads` still holds the old
 * member, as `$.props` holds the old props.
 *
 * `family` must return the same Atom for an equal argument, as
 * `Atom.family` does. `set(arg, value)` and `refresh(arg)` put `arg` in
 * their args, encoded as `MessageLog.structural` does, so the log shows
 * which member was written. A reader lists a family at most once: to read
 * two members, share the `Atom.family` again under another name. Otherwise
 * it behaves as `share`.
 *
 * **Example** (One view per todo, picked by id)
 *
 * ```ts import.meta.vitest
 * import { Component, UiAtom, UiSchema } from "effect/ui"
 * import { Schema } from "effect"
 * import { Atom } from "effect/reactivity"
 *
 * const Todo = Schema.Struct({ title: Schema.String, done: Schema.Boolean })
 * const todoAtom = Atom.family((id: string) =>
 *   Atom.make({ title: id, done: false }).pipe(Atom.keepAlive)
 * )
 * const Todos = UiAtom.family(todoAtom, { name: "Todo", schema: Todo })
 *
 * const Message = UiSchema.TaggedEnum({ Toggled: {} })
 *
 * const TodoView = Component.define({
 *   name: "TodoView",
 *   props: Schema.Struct({ id: Schema.String }),
 *   model: Schema.Null,
 *   message: Message,
 *   reads: { todo: { owner: Todos, select: (_model, props) => props.id } }
 * }).make({
 *   init: () => null,
 *   update: ($) =>
 *     $.run(Todos.set($.props.id, { ...$.reads.todo, done: !$.reads.todo.done })),
 *   view: (h) =>
 *     h.el("button").on("click", Message.Toggled()).children(h.reads.todo.title)
 * })
 * ```
 *
 * @stability unstable
 * @category constructors
 * @since 4.2.0
 */
export const family: {
  <const Name extends string, Arg, R, W>(
    family: (arg: Arg) => Atom.Writable<R, W>,
    options: {
      readonly name: Name
      readonly schema?: Schema.Codec<R, any> | undefined
    }
  ): WritableFamily<Name, Arg, R, W>
  <const Name extends string, Arg, A>(
    family: (arg: Arg) => Atom.Atom<A>,
    options: {
      readonly name: Name
      readonly schema?: Schema.Codec<A, any> | undefined
    }
  ): Family<Name, Arg, A>
} = (
  family: (arg: unknown) => Atom.Atom<any>,
  options: {
    readonly name: string
    readonly schema?: Schema.Codec<any, any> | undefined
  }
): any => {
  const name = options.name
  const SetAtom = write(
    name + ".set",
    { arg: Schema.Any, value: Schema.Any },
    (registry, { arg, value }) => registry.set(family(arg) as Atom.Writable<any>, value)
  )
  const Refresh = write(
    name + ".refresh",
    { arg: Schema.Any },
    (registry, { arg }) => registry.refresh(family(arg))
  )
  const picks = new WeakMap<Kernel.Instance, Pick>()
  // Runs `select` again only once the Model or props change.
  const pick = (reader: Kernel.Instance, at: Pick) => {
    if (
      at.atom === undefined || at.model !== reader.model ||
      at.props !== reader.props
    ) {
      at.model = reader.model
      at.props = reader.props
      try {
        at.atom = family(at.select(reader.model, reader.props))
      } catch (error) {
        at.atom = failed(reader, error)
      }
    }
    return at.atom
  }
  const key = keyFor(name, options.schema, (reader) => {
    let at = picks.get(reader)
    if (at === undefined) {
      const entries = Object.values(
        (reader.component as unknown as Component.Any).definition.reads!
      ).filter((
        entry
      ) => entry === key || (entry as { owner?: unknown }).owner === key)
      if (entries.length > 1) {
        return failed(
          reader,
          new Error(
            reader.path + " reads " + name +
              " twice. A reader picks one member of a family: share the Atom.family again under another name to read a second"
          )
        )
      }
      picks.set(
        reader,
        at = {
          select: (entries[0] as any).select,
          model: undefined,
          props: undefined,
          atom: undefined
        }
      )
      const before = reader.reselect
      reader.reselect = () => {
        before?.()
        const was = at!.atom
        if (pick(reader, at!) !== was) sharedRun.rebind(reader)
      }
    }
    return pick(reader, at)
  })
  key.family = family
  key.set = (arg: unknown, value: unknown) => SetAtom.make({ arg, value })
  key.refresh = (arg: unknown) => Refresh.make({ arg })
  return key
}

interface Pick {
  readonly select: (model: unknown, props: unknown) => unknown
  model: unknown
  props: unknown
  atom: Atom.Atom<any> | undefined
}

const write = (
  command: string,
  args: Schema.Struct.Fields,
  f: (registry: AtomRegistry.AtomRegistry, args: any) => void
) =>
  Command.make(command, { args }, (args) =>
    Effect.map(
      AtomRegistry.AtomRegistry,
      (registry) => (f(registry, args), noop)
    ) as any)

// A key whose reader reads `atomOf(reader)` in its own registry.
const keyFor = (
  name: string,
  schema: Schema.Codec<any, any> | undefined,
  atomOf: (reader: Kernel.Instance) => Atom.Atom<any> | undefined
): Component.SharedKey.Any & Record<string, unknown> => {
  // One owner per tree, registry and Atom, kept while it has a reader.
  const owners = new WeakMap<
    Kernel.Tree,
    WeakMap<AtomRegistry.AtomRegistry, Map<Atom.Atom<any>, Kernel.Instance>>
  >()
  return {
    name,
    sharesSchema: schema,
    receives: Schema.Never,
    "~owner": (reader) => {
      const atom = atomOf(reader)
      if (atom === undefined) return undefined
      // Read the registry from the services the reader's Commands run with, skipping Layers still building.
      // Rebind once such a Layer is ready, or when the reader's own keyed Layer is replaced.
      if (!swapping.has(reader)) {
        swapping.add(reader)
        ;(reader.swaps ??= []).push(() => reader.env.waiting.push(() => sharedRun.rebind(reader)))
      }
      let env = reader.env
      let pending = false
      while (env.ctx === undefined) {
        if (env.cause === undefined && !pending) {
          pending = true
          if (waitingOn.get(reader) !== env) {
            const at = env
            waitingOn.set(reader, at)
            at.waiting.push(() => {
              if (waitingOn.get(reader) === at) waitingOn.delete(reader)
              sharedRun.rebind(reader)
            })
          }
        }
        env = env.parent!
      }
      const registry = Context.getOrUndefined(
        env.ctx,
        AtomRegistry.AtomRegistry
      )
      if (registry === undefined) {
        return failed(
          reader,
          new Error(
            reader.path + " reads " + name +
              ", and no AtomRegistry is provided above it" +
              (pending ? " by a Layer that is ready" : "")
          )
        )
      }
      let byRegistry = owners.get(reader.tree)
      if (byRegistry === undefined) {
        owners.set(reader.tree, byRegistry = new WeakMap())
      }
      let byAtom = byRegistry.get(registry)
      if (byAtom === undefined) byRegistry.set(registry, byAtom = new Map())
      let owner = byAtom.get(atom)
      if (owner === undefined) {
        // Opened here rather than in `bindAll`, so an Atom that throws fails this reader, not its parent.
        try {
          owner = ownerIn(name, reader.tree, registry, atom, byAtom)
        } catch (error) {
          return failed(reader, error)
        }
        byAtom.set(atom, owner)
      }
      return owner
    }
  }
}

// Just enough of an instance for sharedRun: an owner with no reads whose shares is the Atom's value.
// Its subscription closes, and `owners` drops it, when its last reader leaves.
const ownerIn = (
  name: string,
  tree: Kernel.Tree,
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<any>,
  owners: Map<Atom.Atom<any>, Kernel.Instance>
): Kernel.Instance => {
  const owning: sharedRun.Owning = {
    value: registry.get(atom),
    readers: new Readers(() => {
      close()
      owners.delete(atom)
    }),
    seq: undefined,
    round: false,
    collected: noReports,
    held: false
  }
  const owner = {
    tree,
    path: name,
    closed: false,
    owning,
    component: {
      definition: { name, shares: () => registry.get(atom) }
    }
  } as unknown as Kernel.Instance
  const close = registry.subscribe(
    atom,
    () => follow(tree)(() => sharedRun.sync(owner, undefined, undefined))
  )
  return owner
}

const failed = (reader: Kernel.Instance, error: unknown): undefined => {
  Kernel.fail(reader, "shared", Cause.die(error))
  return undefined
}

// Readers already rebinding on their own keyed Layer's swap.
const swapping = new WeakSet<Kernel.Instance>()

// The building Layer each reader waits on, so it queues one rebind per Layer.
const waitingOn = new WeakMap<Kernel.Instance, Kernel.Env>()

class Readers extends Set<Kernel.Instance> {
  readonly close: () => void
  constructor(close: () => void) {
    super()
    this.close = close
  }
  override delete(reader: Kernel.Instance): boolean {
    const had = super.delete(reader)
    if (had && this.size === 0) this.close()
    return had
  }
}
