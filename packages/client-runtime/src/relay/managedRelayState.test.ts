import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { AtomRegistry } from "effect/reactivity";
import { afterEach, vi } from "vite-plus/test";

import {
  managedRelayAccountChanges,
  managedRelaySessionAtom,
  setManagedRelaySession,
} from "./managedRelayState.ts";

let registry = AtomRegistry.make();

function resetRegistry() {
  registry.dispose();
  registry = AtomRegistry.make();
}

describe("managed relay session", () => {
  afterEach(resetRegistry);

  it.effect("updates the token reader without replacing a same-account session", () =>
    Effect.gen(function* () {
      setManagedRelaySession(registry, {
        accountId: "account-1",
        readClerkSessionToken: () => Promise.resolve("first-session-token"),
      });
      const firstSession = registry.get(managedRelaySessionAtom);
      expect(firstSession).not.toBeNull();
      expect(yield* firstSession!.readClerkSessionToken()).toBe("first-session-token");

      setManagedRelaySession(registry, {
        accountId: "account-1",
        readClerkSessionToken: () => Promise.resolve("refreshed-session-token"),
      });

      expect(registry.get(managedRelaySessionAtom)).toBe(firstSession);
      expect(yield* firstSession!.readClerkSessionToken()).toBe("refreshed-session-token");
    }),
  );

  it.effect("fails a Clerk token read that never answers after three tries", () =>
    Effect.gen(function* () {
      const readClerkSessionToken = vi.fn(() => new Promise<string | null>(() => {}));
      setManagedRelaySession(registry, { accountId: "account-1", readClerkSessionToken });
      const session = registry.get(managedRelaySessionAtom)!;

      const readFiber = yield* session.readClerkSessionToken().pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("12 seconds");

      expect((yield* Fiber.join(readFiber)).message).toBe(
        "Timed out obtaining the T3 Connect session token.",
      );
      expect(readClerkSessionToken).toHaveBeenCalledTimes(3);
    }),
  );

  it.effect("emits credential changes only when the managed relay account changes", () =>
    Effect.gen(function* () {
      setManagedRelaySession(registry, {
        accountId: "account-1",
        readClerkSessionToken: () => Promise.resolve(null),
      });
      const changes = yield* managedRelayAccountChanges(registry).pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.promise(() =>
        vi.waitFor(() => {
          expect(registry.getNodes().get(managedRelaySessionAtom)?.listeners.size).toBeGreaterThan(
            0,
          );
        }),
      );

      setManagedRelaySession(registry, {
        accountId: "account-1",
        readClerkSessionToken: () => Promise.resolve("refreshed"),
      });
      setManagedRelaySession(registry, {
        accountId: "account-2",
        readClerkSessionToken: () => Promise.resolve(null),
      });
      setManagedRelaySession(registry, null);

      expect(Array.from(yield* Fiber.join(changes))).toEqual(["account-2", null]);
    }),
  );
});
