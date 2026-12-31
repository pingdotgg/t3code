import * as Cause from "../../Cause.ts"
import * as Context from "../../Context.ts"
import * as Effect from "../../Effect.ts"
import * as Exit from "../../Exit.ts"
import * as Fiber from "../../Fiber.ts"
import * as Scope from "../../Scope.ts"
import * as Stream from "../../Stream.ts"
import type * as Mount from "../Mount.ts"
import { follow, fork, inlined, servicesOf } from "./fork.ts"
import * as Kernel from "./kernel.ts"
import type * as mountArgs from "./mountArgs.ts"
import { isNoop } from "./noop.ts"
import { afterCommit, refsOf } from "./refs.ts"
import { Refs } from "./services.ts"

class Running {
  readonly rec: Kernel.Rec
  mount: Mount.Any
  args: mountArgs.MountArgs | undefined = undefined
  private published: unknown = undefined
  private pending: Array<() => void> | undefined = undefined
  private readonly from: <A>(f: () => A) => A
  fiber: Fiber.Fiber<unknown, unknown> | undefined = undefined
  cut: (<A>(f: () => A) => A) | undefined = undefined
  ctx: Context.Context<any> | undefined = undefined
  readonly scope = Scope.makeUnsafe("sequential")
  constructor(rec: Kernel.Rec, mount: Mount.Any, from: <A>(f: () => A) => A) {
    this.rec = rec
    this.mount = mount
    this.from = from
  }
  get path(): string {
    return this.rec.inst.path
  }
  get node(): unknown {
    return this.rec.node
  }
  private start(): void {
    const inst = this.rec.inst
    const env = inst.env
    let ctx = env.ctx
    if (ctx === undefined) {
      // A `beforeCommit` mount needs no services, so it doesn't wait for a Layer above it.
      if (env.cause === undefined && this.mount.beforeCommit !== true) {
        env.waiting.push(() => env.cause === undefined && this.schedule())
        return
      }
      ctx = servicesOf(env)
    }
    const tree = inst.tree
    const { args, argsSchema, name } = this.mount
    this.published = args
    this.ctx = ctx
    const started = this.from(() => tree.log?.(inst, { _tag: "MountStarted", name, args, argsSchema }))
    let silent: boolean | undefined
    const send = (result: unknown) =>
      Effect.sync(() => {
        const latest = this.mount
        const message = latest.resolve(result as never)
        const noop = isNoop(message)
        silent = noop && silent !== false
        if (noop || this.cut !== undefined) return
        const source = {
          _tag: "Mount",
          seq: started,
          name: latest.name,
          args: latest.args,
          argsSchema: latest.argsSchema
        }
        follow(tree)(() => Kernel.send(inst, message, source))
      })
    const changes = Stream.suspend(() => {
      const kept = this.mount["~args"]
      let made = this.args
      if (made === undefined) {
        const fresh = made = this.args = kept.make(this.published)
        Effect.runSync(
          Scope.addFinalizer(this.scope, Effect.sync(() => kept.close(fresh)))
        )
      }
      return kept.changes(made)
    })
    const scope = this.scope
    const standIn = tree.host.runsMounts
    const fiber = this.fiber = fork(
      tree,
      Context.add(Context.add(ctx, Scope.Scope, scope), Refs, refsOf(inst)),
      Effect.suspend(() =>
        typeof standIn === "function"
          ? standIn(this, send)
          : this.mount.run(this.rec.node as never, args, changes, send)
      ),
      true
    )
    Effect.runSync(Scope.addFinalizer(scope, Fiber.interrupt(fiber)))
    fiber.addObserver((exit) => {
      const failure = Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
        ? exit.cause
        : undefined
      const reason = failure !== undefined
        ? "failed"
        : this.cut === undefined && Exit.isSuccess(exit)
        ? "completed"
        : "closed"
      const run = reason === "closed" && this.cut !== undefined
        ? this.cut
        : follow(tree)
      run(() => {
        tree.log?.(inst, {
          _tag: "MountEnded",
          name,
          started,
          reason,
          silent: silent === true
        })
        if (failure !== undefined) {
          Kernel.fail(inst, "mount", failure, undefined, undefined, name)
        }
      })
    })
  }
  schedule(): void {
    const tree = this.rec.inst.tree
    if (!tree.scheduled) {
      this.pending = undefined
      return this.commit()
    }
    const queue = this.mount.beforeCommit === true ? (tree.committing ??= []) : (tree.committed ??= [])
    if (this.pending === queue) return
    this.pending = queue
    queue.push(() => {
      if (this.pending !== queue) return
      this.pending = undefined
      this.commit()
    })
  }
  private commit(): void {
    if (this.cut !== undefined || this.rec.inst.closed) return
    if (this.ctx === undefined) return this.start()
    const latest = this.mount
    if (latest["~sameArgs"](this.published)) return
    this.published = latest.args
    if (this.args !== undefined) {
      inlined(() => latest["~args"].publish(this.args!, latest.args))
    }
  }
  update(mount: Mount.Any): void {
    if (this.mount === mount) return
    this.mount = mount
    // A pending start or publication moves to the flush that rendered this mount.
    if (this.pending !== undefined || (this.ctx !== undefined && !mount["~sameArgs"](this.published))) {
      this.schedule()
    }
  }
  stop(): void {
    if (this.cut !== undefined) return
    const tree = this.rec.inst.tree
    this.cut = follow(tree)
    const closer = tree.closed ? Fiber.getCurrent() : undefined
    if (closer !== undefined) this.fiber?.interruptUnsafe(closer.id)
    const close = Scope.close(this.scope, Exit.void)
    if (this.ctx === undefined) Effect.runSync(close)
    else fork(tree, this.ctx, close, true)
  }
}

const running = new WeakMap<Kernel.Rec, Running>()

/** @internal */
export const attach = (mount: Mount.Any, rec: Kernel.Rec): void => {
  const tree = rec.inst.tree
  if (!tree.host.runsMounts) {
    if (tree.host.inert === true) afterCommit(tree, () => still(mount, rec))
    return
  }
  const current = running.get(rec)
  if (current !== undefined && current.mount.name === mount.name) {
    return current.update(mount)
  }
  current?.stop()
  const next = new Running(rec, mount, follow(tree))
  running.set(rec, next)
  next.schedule()
}

const still = (mount: Mount.Any, rec: Kernel.Rec): void => {
  const inst = rec.inst
  if (inst.closed) return
  if (mount.paint !== undefined) {
    try {
      return mount.paint(rec.node as never, mount.args)
    } catch {}
  }
  inst.tree.host.skipped?.(inst.path)
}

/** @internal */
export const detach = (rec: Kernel.Rec): void => {
  const current = running.get(rec)
  if (current === undefined) return
  running.delete(rec)
  current.stop()
}
