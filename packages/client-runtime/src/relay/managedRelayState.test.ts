import { EnvironmentId } from "@t3tools/contracts";
import {
  type RelayClientDeviceRecord,
  type RelayClientEnvironmentRecord,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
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

  it.effect("reconciles a failed deregistration without hiding unconfirmed cleanup", () =>
    Effect.gen(function* () {
      setSession();
      const failure = new ManagedRelay.ManagedRelayRequestFailedError({
        action: "unlink relay environment",
        cause: new Error("tunnel cleanup failed"),
        status: 500,
      });
      const verificationFailure = new ManagedRelay.ManagedRelayRequestFailedError({
        action: "list relay-managed environments",
        cause: new Error("listing unavailable"),
        status: 503,
      });
      for (const state of ["revoked", "linked", "unavailable"] as const) {
        const result = yield* deregisterManagedRelayEnvironment(registry, {
          accountId: "account-1",
          environmentId: environment.environmentId,
        }).pipe(
          Effect.provideService(
            ManagedRelay.ManagedRelayClient,
            createClient({
              unlinkEnvironment: () => Effect.fail(failure),
              listEnvironments: () =>
                state === "unavailable"
                  ? Effect.fail(verificationFailure)
                  : Effect.succeed(state === "linked" ? [environment] : []),
            }),
          ),
          Effect.match({
            onFailure: (error) => ({ error }),
            onSuccess: (value) => ({ value }),
          }),
        );
        expect(result).toEqual(
          state === "revoked"
            ? { value: { cleanup: "unconfirmed", cause: failure } }
            : { error: failure },
        );
      }
    }),
  );

  it.effect("preserves a cleanup conflict even when verification cannot confirm a live link", () =>
    Effect.gen(function* () {
      setSession();
      const conflict = new ManagedRelay.ManagedRelayRequestFailedError({
        action: "unlink relay environment",
        cause: new Error("environment was linked again"),
        status: 409,
      });
      for (const verificationAvailable of [false, true]) {
        const result = yield* deregisterManagedRelayEnvironment(registry, {
          accountId: "account-1",
          environmentId: environment.environmentId,
          retryCleanup: true,
        }).pipe(
          Effect.provideService(
            ManagedRelay.ManagedRelayClient,
            createClient({
              unlinkEnvironment: () => Effect.fail(conflict),
              listEnvironments: () =>
                verificationAvailable
                  ? Effect.succeed([])
                  : Effect.fail(
                      new ManagedRelay.ManagedRelayRequestFailedError({
                        action: "list relay-managed environments",
                        cause: new Error("listing unavailable"),
                        status: 503,
                      }),
                    ),
            }),
          ),
          Effect.match({ onFailure: (error) => error, onSuccess: () => null }),
        );
        expect(result).toBe(conflict);
      }
    }),
  );

  it.effect("keeps a cleanup retry retryable when verification is unavailable", () =>
    Effect.gen(function* () {
      setSession();
      const failure = new ManagedRelay.ManagedRelayRequestFailedError({
        action: "unlink relay environment",
        cause: new Error("tunnel has active connections"),
        status: 500,
      });
      const cleanupOnly: Array<boolean | undefined> = [];
      const result = yield* deregisterManagedRelayEnvironment(registry, {
        accountId: "account-1",
        environmentId: environment.environmentId,
        retryCleanup: true,
      }).pipe(
        Effect.provideService(
          ManagedRelay.ManagedRelayClient,
          createClient({
            unlinkEnvironment: (input) => {
              cleanupOnly.push(input.cleanupOnly);
              return Effect.fail(failure);
            },
            listEnvironments: () =>
              Effect.fail(
                new ManagedRelay.ManagedRelayRequestFailedError({
                  action: "list relay-managed environments",
                  cause: new Error("listing unavailable"),
                }),
              ),
          }),
        ),
      );
      expect(result).toEqual({ cleanup: "unconfirmed", cause: failure });
      expect(cleanupOnly).toEqual([true]);
    }),
  );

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
});
