import type * as Clock from "../../Clock.ts"
import type * as Component from "../Component.ts"
import type * as MessageLog from "../MessageLog.ts"
import * as Kernel from "./kernel.ts"
import { boundOf } from "./queryCore.ts"
import { record as sharedRecord } from "./shared.ts"

/** @internal */
export interface Recording {
  readonly record: Kernel.Recorder
  readonly step: <A>(f: () => A) => A
  readonly session: <A>(f: () => A) => A
  readonly follow: NonNullable<Kernel.Tree["follow"]>
  readonly apart: NonNullable<Kernel.Tree["apart"]>
  /** Absent when nothing records. */
  readonly origin?: (() => number | undefined) | undefined
  readonly under?: (<A>(cause: number | undefined, f: () => A) => A) | undefined
  readonly tree: (
    draft: { readonly _tag: string; readonly [field: string]: unknown }
  ) => void
  readonly numberOf: (inst: Kernel.Instance) => number | undefined
}

interface Starting {
  seq: number | undefined
}

const dispatched: MessageLog.Source = { _tag: "Dispatch" }

/** @internal */
export const make = (
  log: MessageLog.MessageLog,
  clock: Clock.Clock,
  session: string,
  app: string
): Recording => {
  const numbers = new WeakMap<Kernel.Instance, number>()
  const seqs = new WeakMap<Kernel.Instance, number>()
  // Pending render cause: positive seq for model/props, negative for queries,
  // zero for distinct query origins. Model/props take precedence. Seqs start
  // at 1; rendering restores positive seqs and omits zero from the log.
  const causes = new WeakMap<Kernel.Instance, number>()
  const outer: Array<number | Starting | undefined> = []
  let born = 0
  let seq = 0
  let origin: number | undefined
  let depth = 0
  let starting: Starting | undefined
  const number = (): number => {
    const next = ++seq
    const cause = origin
    if (starting !== undefined) {
      origin = cause ?? next
      starting.seq = origin
      starting = undefined
    }
    return next
  }
  const under = <A>(
    cause: number | undefined,
    f: () => A,
    start = false
  ): A => {
    const was = origin
    const wasStarting = starting
    origin = cause
    starting = start && cause === undefined && log.enabled
      ? { seq: undefined }
      : undefined
    depth++
    try {
      return f()
    } finally {
      depth--
      origin = was
      starting = wasStarting
    }
  }
  const step = <A>(f: () => A): A => depth > 0 ? f() : under(undefined, f, true)
  const stamp = (cause: number | undefined, next: number) => ({
    seq: next,
    ...(cause === undefined ? undefined : { causedBy: cause }),
    at: clock.currentTimeMillisUnsafe(),
    session
  })
  const sourceOf = (source: unknown): MessageLog.Source =>
    typeof source === "string"
      ? { _tag: "DomEvent", name: source }
      : source instanceof Kernel.Instance
      ? {
        _tag: source.closed ? "Failure" : "Emit",
        path: source.path,
        seq: seqs.get(source) ?? -1
      }
      : (source as MessageLog.Source | undefined) ?? dispatched
  const boundaryOf = (inst: Kernel.Instance): number | undefined => {
    for (
      let at: Kernel.Instance | undefined = inst;
      at !== undefined;
      at = at.parent
    ) {
      if (at.component.layer !== undefined && at.env === inst.env) {
        return numbers.get(at)
      }
    }
    return undefined
  }
  const record: Kernel.Recorder = (inst, draft) => {
    switch (draft._tag) {
      case "Render": {
        outer.push(origin, starting)
        const stored = causes.get(inst)
        origin = stored ? Math.abs(stored) : undefined
        causes.delete(inst)
        starting = undefined
        depth++
        return
      }
      case "Rendered": {
        depth--
        starting = outer.pop() as Starting | undefined
        origin = outer.pop() as number | undefined
        return
      }
    }
    if (!log.enabled) return
    let instance = numbers.get(inst)
    if (instance === undefined) numbers.set(inst, instance = born++)
    const cause = origin
    const next = number()
    const entry: Record<string, unknown> = {
      ...draft,
      ...stamp(cause, next),
      path: inst.path,
      instance,
      component: inst.component
    }
    if (draft._tag === "Update" || draft._tag === "Mounted") {
      const boundary = boundaryOf(inst)
      if (boundary !== undefined) entry.boundary = boundary
      const bound = boundOf(inst.component as never)
      if (bound !== undefined) entry.queries = inst.results ?? bound.empty
    }
    switch (draft._tag) {
      case "Update": {
        entry.source = sourceOf(draft.source)
        if (draft.viewTransition === undefined) delete entry.viewTransition
        entry.lists = draft.lists ?? []
        entry.sends = draft.sends ?? []
        if (inst.look !== undefined) {
          entry.shared = sharedRecord(inst.component as never, inst.look)
        }
        if (
          (inst.component as unknown as Component.Any).definition.collects !==
            undefined
        ) {
          entry.collected = inst.owning!.collected
        }
        if (draft.model !== inst.model && origin !== undefined) {
          causes.set(inst, origin)
        }
        seqs.set(inst, next)
        break
      }
      // A mounting instance's first render emits no `Render` to consume a cause.
      case "QueryChanged": {
        if (origin === undefined || inst.rendered === undefined) break
        const was = causes.get(inst)
        if (was === undefined) causes.set(inst, -origin)
        else if (was < 0 && was !== -origin) causes.set(inst, 0)
        break
      }
      case "PropsChanged": {
        if (origin !== undefined && inst.rendered !== undefined) {
          causes.set(inst, origin)
        }
        break
      }
      case "Mounted": {
        seqs.set(inst, next)
        break
      }
      case "Failed": {
        if (draft.issued === undefined) delete entry.issued
        const update = draft.update as {
          readonly message: unknown
          readonly source: unknown
        } | undefined
        if (update === undefined) delete entry.update
        else {entry.update = {
            message: update.message,
            source: sourceOf(update.source)
          }}
        seqs.set(inst, next)
        break
      }
    }
    log.record(entry as unknown as MessageLog.Entry)
    return next
  }
  return {
    record,
    step,
    session: (f) => {
      if (!log.enabled) return under(undefined, f)
      const next = ++seq
      log.record(
        {
          _tag: "SessionStarted",
          app,
          ...stamp(undefined, next)
        } as MessageLog.Entry
      )
      return under(next, f)
    },
    follow: (late) => {
      const from = origin
      const opening = late ? starting : undefined
      return from === undefined && opening === undefined ? step : (f) => {
        const cause = from ?? opening!.seq
        return cause === undefined ? step(f) : under(cause, f)
      }
    },
    apart: (f) => {
      const was = depth
      const wasOrigin = origin
      const wasStarting = starting
      depth = 0
      origin = starting = undefined
      try {
        return f()
      } finally {
        depth = was
        origin = wasOrigin
        starting = wasStarting
      }
    },
    origin: () => origin,
    under: (cause, f) => under(cause, f),
    tree: (draft) => {
      if (!log.enabled) return
      const cause = origin
      log.record(
        { ...draft, ...stamp(cause, number()) } as unknown as MessageLog.Entry
      )
    },
    numberOf: (inst) => numbers.get(inst)
  }
}
