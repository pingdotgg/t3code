import { EnvironmentRegistry, Wakeups } from "@t3tools/client-runtime/connection";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { provideAtomRuntime } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AtomRegistry } from "effect/reactivity";

import { appAtomRegistry } from "../state/atom-registry";
import { environmentShell } from "../state/shell";
import { environmentThreads } from "../state/threads";
import { connectionAtomRuntime } from "./runtime";

export const refreshInBackground = Effect.fn("mobile.refreshInBackground")(
  function* (target: ScopedThreadRef | null) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const { background } = yield* Wakeups.ConnectionWakeups;
    if (!background) return false;
    const entries = yield* SubscriptionRef.get(registry.entries);
    const ids = [...enabledEnvironmentIds({ isReady: true, entries })];
    const refresh = (id: EnvironmentId) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* registry.retryNow(id);
          yield* AtomRegistry.mount(appAtomRegistry, environmentShell.stateAtom(id));
          if (!target) return yield* background.request(id, null);
          yield* AtomRegistry.mount(
            appAtomRegistry,
            environmentThreads.stateAtom(id, target.threadId),
          );
          yield* Effect.all(
            [background.request(id, null), background.request(id, target.threadId)],
            {
              concurrency: "unbounded",
            },
          );
        }),
      );
    if (target) {
      if (!ids.includes(target.environmentId)) return false;
      yield* refresh(target.environmentId);
      return true;
    }
    if (ids.length === 0) return false;
    const concurrency = 3;
    const perHostMs = 15_000 / Math.ceil(ids.length / concurrency);
    const results = yield* Effect.forEach(
      ids,
      (id) => refresh(id).pipe(Effect.timeoutOption(perHostMs)),
      { concurrency },
    );
    return results.some(Option.isSome);
  },
  provideAtomRuntime(appAtomRegistry, connectionAtomRuntime),
  // Leave time for native startup and completion within the 30-second iOS push window.
  Effect.timeout("18 seconds"),
);
