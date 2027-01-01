import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";

export type ConnectionWakeup =
  | "application-active"
  | "application-active-probe"
  | "application-active-long"
  | "application-focused"
  | "credentials-changed"
  | "network-changed";

function isApplicationActiveWakeup(reason: ConnectionWakeup): boolean {
  return (
    reason === "application-active" ||
    reason === "application-active-probe" ||
    reason === "application-active-long"
  );
}

export function resetsRetryBackoff(reason: ConnectionWakeup): boolean {
  return isApplicationActiveWakeup(reason) || reason === "network-changed";
}

export function shouldResubscribeAfterWakeup(reason: ConnectionWakeup): boolean {
  return isApplicationActiveWakeup(reason);
}

// A brief app switch (the mobile probe) does not justify listing the whole account again.
export function shouldRelistAccountAfterWakeup(reason: ConnectionWakeup): boolean {
  return (
    reason === "application-active" ||
    reason === "application-active-long" ||
    reason === "application-focused"
  );
}

// Focus fires on every window switch; any wakeup would arm a running probe's silent-socket check.
export function reachesConnectionSupervisor(reason: ConnectionWakeup): boolean {
  return reason !== "application-focused";
}

function refreshKey(environmentId: EnvironmentId, threadId: ThreadId | null) {
  return JSON.stringify([environmentId, threadId]);
}

// A suspended socket can still look live. Only a subscription started for this wake
// can confirm catch-up, and its owner must flush before the OS suspends us again.
export function makeBackgroundRefresh() {
  const reloads = new Map<string, () => void>();
  type Pending = { readonly done: Deferred.Deferred<void>; waiters: number };
  const pending = new Map<string, Pending>();
  const request = Effect.fn("BackgroundRefresh.request")(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId | null,
  ) {
    const key = refreshKey(environmentId, threadId);
    const current = pending.get(key) ?? { done: Deferred.makeUnsafe<void>(), waiters: 0 };
    if (++current.waiters === 1) {
      pending.set(key, current);
      reloads.get(key)?.();
    }
    yield* Deferred.await(current.done).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (--current.waiters === 0 && pending.get(key) === current) pending.delete(key);
        }),
      ),
    );
  });

  const watch = Effect.fn("BackgroundRefresh.watch")(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId | null,
    reload: () => void,
  ) {
    const key = refreshKey(environmentId, threadId);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (reloads.get(key) === reload) reloads.delete(key);
      }),
    );
    reloads.set(key, reload);
    const scope = yield* Effect.scope;
    let attempt: Pending | undefined;
    return {
      begin() {
        attempt = pending.get(key);
      },
      synchronized(flush: Effect.Effect<void>) {
        const current = attempt;
        attempt = undefined;
        if (!current || pending.get(key) !== current || reloads.get(key) !== reload)
          return Effect.void;
        pending.delete(key);
        return Deferred.complete(current.done, flush).pipe(Effect.forkIn(scope), Effect.asVoid);
      },
    };
  });
  return { request, watch };
}

export class ConnectionWakeups extends Context.Service<
  ConnectionWakeups,
  {
    readonly changes: Stream.Stream<ConnectionWakeup>;
    readonly background?: ReturnType<typeof makeBackgroundRefresh>;
  }
>()("@t3tools/client-runtime/connection/wakeups/ConnectionWakeups") {}

const make = (service: ConnectionWakeups["Service"]) => ConnectionWakeups.of(service);

export const layer = (service: ConnectionWakeups["Service"]) =>
  Layer.succeed(ConnectionWakeups, make(service));
