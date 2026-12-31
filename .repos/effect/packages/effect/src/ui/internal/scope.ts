/**
 * A local copy of the `effect` internal that adds a finalizer to a scope
 * synchronously, keyed so that one owner can register at most one finalizer.
 * It writes `Scope.state` the way `effect` does.
 *
 * @internal
 */
import type * as Effect from "../../Effect.ts"
import type * as Exit from "../../Exit.ts"
import type * as Scope from "../../Scope.ts"

/** @internal */
export const scopeAddFinalizerUnsafe = (
  scope: Scope.Scope,
  key: {},
  finalizer: (exit: Exit.Exit<any, any>) => Effect.Effect<unknown>
): void => {
  if (scope.state._tag === "Empty") {
    scope.state = {
      _tag: "Open",
      finalizerKey: key,
      finalizer,
      finalizers: undefined
    }
  } else if (scope.state._tag === "Open") {
    const state = scope.state
    if (state.finalizer !== undefined) {
      state.finalizers = new Map([[state.finalizerKey!, state.finalizer]])
      state.finalizerKey = undefined
      state.finalizer = undefined
      state.finalizers.set(key, finalizer)
    } else {
      state.finalizers!.set(key, finalizer)
    }
  }
}
