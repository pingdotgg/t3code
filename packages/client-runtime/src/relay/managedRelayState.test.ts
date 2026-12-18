import { EnvironmentId } from "@t3tools/contracts";
import {
  type RelayClientDeviceRecord,
  type RelayClientEnvironmentRecord,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { AtomRegistry } from "effect/reactivity";
import { afterEach, vi } from "vite-plus/test";

import * as ManagedRelay from "./managedRelay.ts";
import {
  createManagedRelaySession,
  deregisterManagedRelayEnvironment,
  ManagedRelaySessionError,
  managedRelaySessionAtom,
  setManagedRelaySession,
} from "./managedRelayState.ts";

let registry = AtomRegistry.make();

const environment = {
  environmentId: EnvironmentId.make("environment-1"),
  label: "Main environment",
  endpoint: {
    httpBaseUrl: "https://environment.example.test",
    wsBaseUrl: "wss://environment.example.test",
    providerKind: "cloudflare_tunnel",
  },
  linkedAt: "2026-06-01T00:00:00.000Z",
} satisfies RelayClientEnvironmentRecord;

const device = {
  deviceId: "device-1",
  label: "Julius iPhone",
  platform: "ios",
  iosMajorVersion: 18,
  appVersion: null,
  notifications: {
    enabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
  liveActivities: {
    enabled: true,
  },
  updatedAt: "2026-06-01T00:00:00.000Z",
} satisfies RelayClientDeviceRecord;

function resetRegistry() {
  registry.dispose();
  registry = AtomRegistry.make();
}

function createClient(overrides?: Partial<ManagedRelay.ManagedRelayClient["Service"]>) {
  return ManagedRelay.ManagedRelayClient.of({
    relayUrl: "https://relay.example.test",
    listEnvironments: () => Effect.succeed([environment]),
    listDevices: () => Effect.succeed([device]),
    createEnvironmentLinkChallenge: () => Effect.die("unused"),
    linkEnvironment: () => Effect.die("unused"),
    unlinkEnvironment: () => Effect.die("unused"),
    getT3ChatLink: () => Effect.die("unused"),
    createT3ChatLinkRequest: () => Effect.die("unused"),
    unlinkT3Chat: () => Effect.die("unused"),
    listHostRequests: () => Effect.die("unused"),
    approveHostRequest: () => Effect.die("unused"),
    rejectHostRequest: () => Effect.die("unused"),
    getEnvironmentStatus: () =>
      Effect.succeed({
        environmentId: environment.environmentId,
        endpoint: environment.endpoint,
        status: "online",
        checkedAt: "2026-06-01T00:00:00.000Z",
      }),
    connectEnvironment: () => Effect.die("unused"),
    registerDevice: () => Effect.die("unused"),
    unregisterDevice: () => Effect.die("unused"),
    registerLiveActivity: () => Effect.die("unused"),
    getAgentActivitySnapshot: () => Effect.die("unused"),
    resetTokenCache: Effect.void,
    ...overrides,
  });
}

function setSession() {
  setManagedRelaySession(registry, {
    accountId: "account-1",
    readClerkToken: () => Promise.resolve("clerk-token"),
  });
}

function clerkToken(expiresAtSeconds: number): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  return `${encode({ alg: "RS256" })}.${encode({ exp: expiresAtSeconds })}.c2lnbmF0dXJl`;
}

describe("createManagedRelayQueryManager", () => {
  afterEach(resetRegistry);

  it.effect("rejects deregistration after the account changes", () =>
    Effect.gen(function* () {
      const unlinkEnvironment = vi.fn(() => Effect.succeed({ ok: true }));
      setSession();

      const error = yield* deregisterManagedRelayEnvironment(registry, {
        accountId: "previous-account",
        environmentId: environment.environmentId,
      }).pipe(
        Effect.provideService(ManagedRelay.ManagedRelayClient, createClient({ unlinkEnvironment })),
        Effect.flip,
      );

      expect(error).toBeInstanceOf(ManagedRelaySessionError);
      expect(unlinkEnvironment).not.toHaveBeenCalled();
    }),
  );

  it.effect("deduplicates concurrent Clerk token reads and reuses the token until JWT expiry", () =>
    Effect.gen(function* () {
      const token = clerkToken(4_102_444_800);
      let resolveToken!: (value: string) => void;
      const readClerkToken = vi.fn(
        () =>
          new Promise<string>((resolve) => {
            resolveToken = resolve;
          }),
      );
      const session = createManagedRelaySession({
        accountId: "account-1",
        readClerkToken,
      });

      const readsFiber = yield* Effect.all([session.readClerkToken(), session.readClerkToken()], {
        concurrency: "unbounded",
      }).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      expect(readClerkToken).toHaveBeenCalledTimes(1);

      resolveToken(token);
      expect(yield* Fiber.join(readsFiber)).toEqual([token, token]);
      expect(yield* session.readClerkToken()).toBe(token);
      expect(readClerkToken).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect(
    "returns a still-valid token inside the renewal window while refreshing it in the background",
    () =>
      Effect.gen(function* () {
        const nowMillis = yield* Clock.currentTimeMillis;
        const first = clerkToken(Math.floor(nowMillis / 1_000) + 20);
        const second = clerkToken(Math.floor(nowMillis / 1_000) + 3_620);
        const secondRead = Promise.withResolvers<string | null>();
        const readClerkToken = vi
          .fn<() => Promise<string | null>>()
          .mockImplementationOnce(() => Promise.resolve(first))
          .mockImplementationOnce(() => secondRead.promise);
        const session = createManagedRelaySession({ accountId: "account-1", readClerkToken });

        expect(yield* session.readClerkToken()).toBe(first);
        expect(readClerkToken).toHaveBeenCalledTimes(1);

        // Within 30 s of expiry the cached token still answers without waiting on Clerk.
        expect(yield* session.readClerkToken()).toBe(first);
        expect(readClerkToken).toHaveBeenCalledTimes(2);

        secondRead.resolve(second);
        yield* Effect.promise(() => secondRead.promise);
        expect(yield* session.readClerkToken()).toBe(second);
        expect(readClerkToken).toHaveBeenCalledTimes(2);
      }),
  );

  it.effect("replaces a Clerk token read that has not answered after 4 seconds", () =>
    Effect.gen(function* () {
      const token = clerkToken(4_102_444_800);
      const readClerkToken = vi
        .fn<() => Promise<string | null>>()
        .mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValue(token);
      const session = createManagedRelaySession({ accountId: "account-1", readClerkToken });

      const readsFiber = yield* Effect.all([session.readClerkToken(), session.readClerkToken()], {
        concurrency: "unbounded",
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("3999 millis");
      expect(readClerkToken).toHaveBeenCalledTimes(1);

      yield* TestClock.adjust("1 millis");
      expect(yield* Fiber.join(readsFiber)).toEqual([token, token]);
      expect(readClerkToken).toHaveBeenCalledTimes(2);
    }),
  );

  it.effect("updates the token provider without replacing a same-account session", () =>
    Effect.gen(function* () {
      const firstRead = vi.fn(() => Promise.resolve<string | null>(null));
      setManagedRelaySession(registry, {
        accountId: "account-1",
        readClerkToken: firstRead,
      });
      const firstSession = registry.get(managedRelaySessionAtom);
      expect(firstSession).not.toBeNull();
      expect(yield* firstSession!.readClerkToken()).toBeNull();

      const secondRead = vi.fn(() => Promise.resolve<string | null>("refreshed-token"));
      setManagedRelaySession(registry, {
        accountId: "account-1",
        readClerkToken: secondRead,
      });

      expect(registry.get(managedRelaySessionAtom)).toBe(firstSession);
      expect(yield* firstSession!.readClerkToken()).toBe("refreshed-token");
      expect(firstRead).toHaveBeenCalledTimes(1);
      expect(secondRead).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("refreshes synchronously when a cached Clerk token is within 5 seconds of expiry", () =>
    Effect.gen(function* () {
      const firstToken = clerkToken(100);
      const secondToken = clerkToken(200);
      const readClerkToken = vi
        .fn<() => Promise<string | null>>()
        .mockResolvedValueOnce(firstToken)
        .mockResolvedValueOnce(secondToken);
      const session = createManagedRelaySession({ accountId: "account-1", readClerkToken });

      yield* TestClock.setTime(50_000);
      expect(yield* session.readClerkToken()).toBe(firstToken);
      expect(readClerkToken).toHaveBeenCalledTimes(1);

      // With only 4 seconds left, do not return the nearly-expired token; wait for a fresh one.
      yield* TestClock.setTime(96_000);
      expect(yield* session.readClerkToken()).toBe(secondToken);
      expect(readClerkToken).toHaveBeenCalledTimes(2);
    }),
  );

  it.effect(
    "uses monotonic time so a backward wall-clock jump does not rejoin a timed-out token read",
    () =>
      Effect.gen(function* () {
        const token = clerkToken(4_102_444_800);
        let wallTimeMs = 1_000_000;
        const readClerkToken = vi
          .fn<() => Promise<string | null>>()
          .mockReturnValueOnce(new Promise(() => {}))
          .mockResolvedValue(token);
        const session = createManagedRelaySession({ accountId: "account-1", readClerkToken });

        const baseClock = yield* Clock.Clock;
        const jitterClock: Clock.Clock = {
          ...baseClock,
          currentTimeMillisUnsafe: () => wallTimeMs,
          currentTimeMillis: Effect.sync(() => wallTimeMs),
        };

        const fiber = yield* session
          .readClerkToken()
          .pipe(Effect.provideService(Clock.Clock, jitterClock), Effect.forkChild);
        yield* Effect.yieldNow;
        expect(readClerkToken).toHaveBeenCalledTimes(1);

        // Simulate an NTP step backwards right before the 4 s timeout fires.
        wallTimeMs = 990_000;
        yield* TestClock.adjust("4 seconds");
        expect(yield* Fiber.join(fiber)).toBe(token);
        expect(readClerkToken).toHaveBeenCalledTimes(2);
      }),
  );

  it.effect(
    "waits only the remaining budget of a stalled background renewal instead of a full extra 4 seconds",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(100_000);
        const firstToken = clerkToken(107); // 7 s remaining: valid (>5 s), inside 30 s renewal window.
        const secondToken = clerkToken(400);
        const readClerkToken = vi
          .fn<() => Promise<string | null>>()
          .mockResolvedValueOnce(firstToken)
          .mockReturnValueOnce(new Promise(() => {}))
          .mockResolvedValueOnce(secondToken);
        const session = createManagedRelaySession({ accountId: "account-1", readClerkToken });

        expect(yield* session.readClerkToken()).toBe(firstToken);
        expect(readClerkToken).toHaveBeenCalledTimes(1);

        // Triggers the background renewal at t=100s while returning the still-valid cached token.
        expect(yield* session.readClerkToken()).toBe(firstToken);
        expect(readClerkToken).toHaveBeenCalledTimes(2);

        // Advance 2.5 s: cached token now has 4.5 s left (<=5 s skew), so caller must wait for renewal.
        yield* TestClock.adjust("2500 millis");
        const fiber = yield* session.readClerkToken().pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        expect(readClerkToken).toHaveBeenCalledTimes(2);

        // Only 1.5 s remain on the background renewal's 4 s monotonic budget.
        yield* TestClock.adjust("1499 millis");
        expect(readClerkToken).toHaveBeenCalledTimes(2);

        yield* TestClock.adjust("1 millis");
        expect(yield* Fiber.join(fiber)).toBe(secondToken);
        expect(readClerkToken).toHaveBeenCalledTimes(3);
      }),
  );

  it.effect(
    "caps concurrent unsettled token reads to prevent orphan retry storms and resolves when an earlier read succeeds",
    () =>
      Effect.gen(function* () {
        const firstPending = Promise.withResolvers<string | null>();
        const secondPending = Promise.withResolvers<string | null>();
        const readClerkToken = vi
          .fn<() => Promise<string | null>>()
          .mockReturnValueOnce(firstPending.promise)
          .mockReturnValueOnce(secondPending.promise)
          .mockResolvedValue(clerkToken(4_102_444_800));
        const session = createManagedRelaySession({ accountId: "account-1", readClerkToken });

        const firstCall = yield* session.readClerkToken().pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("4 seconds");
        expect(readClerkToken).toHaveBeenCalledTimes(2);
        // Attempt 3 hits the cap of 2 unsettled reads and waits on them instead of spawning a 3rd.
        yield* TestClock.adjust("8 seconds");
        const timeoutError = yield* Fiber.join(firstCall);
        expect(timeoutError).toBeInstanceOf(ManagedRelaySessionError);
        expect(readClerkToken).toHaveBeenCalledTimes(2);

        // A later caller while both reads are still unsettled also does not spawn more orphans,
        // and immediately resolves when the first read finally answers.
        const recoveredToken = clerkToken(4_102_444_800);
        const secondCall = yield* session.readClerkToken().pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        expect(readClerkToken).toHaveBeenCalledTimes(2);

        firstPending.resolve(recoveredToken);
        expect(yield* Fiber.join(secondCall)).toBe(recoveredToken);
        expect(readClerkToken).toHaveBeenCalledTimes(2);
      }),
  );

  it.effect(
    "limits concurrent reads to 1 on HTTP 429 and surfaces the last observed failure on timeout",
    () =>
      Effect.gen(function* () {
        let observedFailure: {
          readonly stage: "http";
          readonly status: number;
          readonly retryAfterSeconds: number;
          readonly message: string;
        } | null = null;
        const firstRead = Promise.withResolvers<string | null>();
        const readClerkToken = vi.fn<() => Promise<string | null>>(() => {
          observedFailure = {
            stage: "http",
            status: 429,
            retryAfterSeconds: 20,
            message: "HTTP 429 (retry after 20s)",
          };
          return firstRead.promise;
        });
        const session = createManagedRelaySession({
          accountId: "account-1",
          readClerkToken,
          lastClerkTokenFailure: () => observedFailure,
        });

        const fiber = yield* session.readClerkToken().pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("12 seconds");
        const error = yield* Fiber.join(fiber);

        expect(readClerkToken).toHaveBeenCalledTimes(1);
        expect(error).toBeInstanceOf(ManagedRelaySessionError);
        expect(error.message).toBe(
          "Timed out obtaining the T3 Connect session token (HTTP 429 (retry after 20s)).",
        );
        expect(error.cause).toEqual(observedFailure);

        // Once the failed read settles, a brand-new read that hangs silently must not blame
        // the stale failure object from the previous batch.
        firstRead.reject(new Error("exhausted"));
        yield* Effect.yieldNow;
        readClerkToken.mockImplementation(() => new Promise(() => {}));
        const nextFiber = yield* session.readClerkToken().pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("12 seconds");
        const nextError = yield* Fiber.join(nextFiber);
        expect(nextError.message).toBe("Timed out obtaining the T3 Connect session token.");
        expect(nextError.cause).toBeUndefined();
      }),
  );

  it.effect("limits concurrent reads to 1 when desktop keychain token storage times out", () =>
    Effect.gen(function* () {
      let observedFailure: {
        readonly stage: "storage";
        readonly message: string;
      } | null = null;
      const readClerkToken = vi.fn<() => Promise<string | null>>(() => {
        observedFailure = {
          stage: "storage",
          message: "Timed out during Clerk token storage getItem after 3500ms",
        };
        return new Promise(() => {});
      });
      const session = createManagedRelaySession({
        accountId: "account-1",
        readClerkToken,
        lastClerkTokenFailure: () => observedFailure,
      });

      const fiber = yield* session.readClerkToken().pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("12 seconds");
      const error = yield* Fiber.join(fiber);

      expect(readClerkToken).toHaveBeenCalledTimes(1);
      expect(error.cause).toEqual(observedFailure);
    }),
  );
});
