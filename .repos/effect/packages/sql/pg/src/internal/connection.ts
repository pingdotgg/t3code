import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import { constFalse } from "effect/Function"
import type * as Scope from "effect/Scope"
import type { SqlError } from "effect/sql/SqlError"
import type * as Tracer from "effect/Tracer"

/** @internal */
export const internalsKey = "~@effect/sql-pg/PgConnection/internals" as const

/** @internal */
export const rootConnectSpan = Context.Reference<boolean>("~@effect/sql-pg/PgConnection/rootConnectSpan", {
  defaultValue: constFalse
})

/** @internal */
export interface ConnectionInternals {
  /** The pool item identity: the unpinned base connection. */
  readonly base: object
  readonly deadError: () => SqlError | undefined
  /** Fired when a pool must stop reusing the connection. */
  readonly retireHooks: Set<() => void>
  /** Calls back once the transport has emitted `close`. */
  readonly onTransportClose: (f: () => void) => void
  /**
   * Installed by a multiplexed pool so that pinning the session also takes it
   * out of shared circulation for as long as the pin lasts. Every route to an
   * exclusive session goes through `pin`, including `stream` and `listen`, so
   * this is the one place that covers them all.
   */
  reserve?: Effect.Effect<void, never, Scope.Scope> | undefined
  /** Set by `PgConnection.make` so `PgPool` can link `db.connect` to the attempt span. */
  connectSpan?: Tracer.AnySpan | undefined
}

/** @internal */
export const connectionInternals = (connection: object): ConnectionInternals =>
  (connection as Record<typeof internalsKey, ConnectionInternals>)[internalsKey]
