import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  makeManagedTunnelRecovery,
  retryManagedTunnelRegistration,
  shouldJitterManagedTunnelRegistration,
  watchManagedTunnelOrigin,
} from "./managedTunnelStartup.ts";

describe("retryManagedTunnelRegistration", () => {
  it.effect("does not fall back or retry when registration is permanently rejected", () =>
    Effect.gen(function* () {
      let attempts = 0;
      let fallbacks = 0;
      const error = yield* Effect.flip(
        retryManagedTunnelRegistration(
          Effect.suspend(() => {
            attempts += 1;
            return Effect.fail("not authorized");
          }),
          () => false,
          Effect.sync(() => {
            fallbacks += 1;
          }),
        ),
      );
      expect(error).toBe("not authorized");
      expect(attempts).toBe(1);
      expect(fallbacks).toBe(0);
    }),
  );
});

describe("makeManagedTunnelRecovery", () => {
  it.effect.each([
    { name: "a request dropped before the relay leaves the cooldown", contactsRelay: false },
    { name: "a request superseded at the relay extends the cooldown", contactsRelay: true },
  ])("$name", ({ contactsRelay }) =>
    Effect.gen(function* () {
      const tunnel = (id: string) => ({
        providerKind: "cloudflare_tunnel" as const,
        connectorToken: id,
        tunnelId: id,
      });
      let active = tunnel("first");
      const recover = yield* makeManagedTunnelRecovery({
        recover: (expected, { onRelayRequest }) =>
          Effect.gen(function* () {
            if (expected.tunnelId !== active.tunnelId) {
              if (contactsRelay) yield* onRelayRequest;
              return false;
            }
            yield* onRelayRequest;
            active = tunnel(active.tunnelId === "first" ? "second" : "third");
            return true;
          }),
        isRetryable: () => false,
      });
      const first = active;
      expect(yield* recover(first)).toBe(true);
      const requests = yield* Queue.sliding<typeof first>(1);
      yield* Queue.offer(requests, first);
      yield* Stream.fromQueue(requests).pipe(Stream.runForEach(recover), Effect.forkChild);
      yield* TestClock.adjust("3 minutes");
      yield* Queue.offer(requests, active);
      yield* TestClock.adjust("1 minute");
      expect(active.tunnelId).toBe(contactsRelay ? "second" : "third");
      yield* TestClock.adjust("8 minutes");
      expect(active.tunnelId).toBe("third");
    }),
  );
});

describe("watchManagedTunnelOrigin", () => {
  const localOrigin = "http://127.0.0.1:3773";

  /** Runs the watcher for `minutes`, serving each check the next ingress in `ingress`. */
  const watch = (input: {
    readonly ingress: ReadonlyArray<string | null>;
    readonly minutes: number;
    readonly failRegistration?: boolean;
  }) =>
    Effect.gen(function* () {
      let checks = 0;
      const registeredAtMinute: Array<number> = [];
      let minute = 0;
      const fiber = yield* watchManagedTunnelOrigin({
        localOrigin,
        readIngressOrigin: Effect.sync(
          () => input.ingress[Math.min(checks++, input.ingress.length - 1)] ?? null,
        ),
        register: Effect.suspend(() => {
          registeredAtMinute.push(minute);
          return input.failRegistration ? Effect.fail("relay unavailable") : Effect.void;
        }),
      }).pipe(Effect.forkChild);
      while (minute < input.minutes) {
        minute += 1;
        yield* TestClock.adjust("1 minute");
      }
      yield* Fiber.interrupt(fiber);
      return { checks, registeredAtMinute };
    });

  it.effect("leaves a matching or unknown ingress alone", () =>
    Effect.gen(function* () {
      const result = yield* watch({
        ingress: [null, `${localOrigin}/`, localOrigin],
        minutes: 5,
      });
      expect(result.checks).toBe(5);
      expect(result.registeredAtMinute).toEqual([]);
    }),
  );

  it.effect("backs off while the relay keeps routing elsewhere", () =>
    Effect.gen(function* () {
      const result = yield* watch({ ingress: ["http://127.0.0.1:46169"], minutes: 20 });
      expect(result.registeredAtMinute).toEqual([1, 3, 7, 15]);
    }),
  );
});

describe("shouldJitterManagedTunnelRegistration", () => {
  it("jitters only legacy pre-confirmation upgrades, not fresh links or woken hosts", () => {
    expect(
      shouldJitterManagedTunnelRegistration({
        startedConfirmed: false,
        desiredCliLinkMode: "managed",
        hasRuntimeConfig: true,
        hasConfirmedOrigin: false,
      }),
    ).toBe(true);
    expect(
      shouldJitterManagedTunnelRegistration({
        startedConfirmed: false,
        desiredCliLinkMode: "managed",
        hasRuntimeConfig: false,
        hasConfirmedOrigin: false,
      }),
    ).toBe(false);
    expect(
      shouldJitterManagedTunnelRegistration({
        startedConfirmed: false,
        desiredCliLinkMode: "managed",
        hasRuntimeConfig: true,
        hasConfirmedOrigin: true,
      }),
    ).toBe(false);
    expect(
      shouldJitterManagedTunnelRegistration({
        startedConfirmed: false,
        desiredCliLinkMode: "publish_only",
        hasRuntimeConfig: true,
        hasConfirmedOrigin: false,
      }),
    ).toBe(false);
    expect(
      shouldJitterManagedTunnelRegistration({
        startedConfirmed: true,
        desiredCliLinkMode: "managed",
        hasRuntimeConfig: true,
        hasConfirmedOrigin: false,
      }),
    ).toBe(false);
  });
});
