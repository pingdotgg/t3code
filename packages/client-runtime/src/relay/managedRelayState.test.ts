import { EnvironmentId } from "@t3tools/contracts";
import {
  type RelayClientDeviceRecord,
  type RelayClientEnvironmentRecord,
  type RelayEnvironmentRegistrationRemovalOutcome,
  RelayAuthInvalidError,
  RelayInternalError,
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
    removeEnvironmentRegistration: () => Effect.die("unused"),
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

  describe("deregisterManagedRelayEnvironment", () => {
    const bound = { ...environment, registrationId: "registration-1" };
    const input = { accountId: "account-1", environment: bound };
    const failed = (fields: Partial<ManagedRelay.ManagedRelayRequestFailedError>) =>
      new ManagedRelay.ManagedRelayRequestFailedError({
        action: "unlink relay environment",
        cause: new Error("relay failure"),
        ...fields,
      });

    function relayFake(options: {
      readonly removal: Effect.Effect<
        RelayEnvironmentRegistrationRemovalOutcome,
        ManagedRelay.ManagedRelayClientError
      >;
      readonly listed?: Effect.Effect<
        ReadonlyArray<RelayClientEnvironmentRecord>,
        ManagedRelay.ManagedRelayClientError
      >;
    }) {
      const calls = {
        removals: [] as Array<{ environmentId: string; registrationId: string }>,
        lists: 0,
        unlinks: 0,
      };
      const client = createClient({
        removeEnvironmentRegistration: ({ environmentId, registrationId }) =>
          Effect.suspend(() => {
            calls.removals.push({ environmentId, registrationId });
            return options.removal;
          }),
        listEnvironments: () =>
          Effect.suspend(() => {
            calls.lists += 1;
            return options.listed ?? Effect.die("unexpected list");
          }),
        unlinkEnvironment: () =>
          Effect.sync(() => {
            calls.unlinks += 1;
            return { ok: true as const };
          }),
      });
      return { calls, client };
    }

    it.effect("maps each relay outcome and sends the bound registration", () =>
      Effect.gen(function* () {
        setSession();
        const expected = {
          revoked: "removed",
          revoked_teardown_incomplete: "removed_cleanup_incomplete",
          stale: "stale",
          already_absent: "already_absent",
        } as const;
        for (const [outcome, result] of Object.entries(expected)) {
          const fake = relayFake({
            removal: Effect.succeed(outcome as RelayEnvironmentRegistrationRemovalOutcome),
          });
          const value = yield* deregisterManagedRelayEnvironment(registry, input).pipe(
            Effect.provideService(ManagedRelay.ManagedRelayClient, fake.client),
          );
          expect(value).toEqual({ outcome: result });
          expect(fake.calls).toEqual({
            removals: [
              { environmentId: environment.environmentId, registrationId: "registration-1" },
            ],
            lists: 0,
            unlinks: 0,
          });
        }
      }),
    );

    it.effect("reports unsupported without a registration id or on a relay without the route", () =>
      Effect.gen(function* () {
        setSession();
        const legacy = relayFake({ removal: Effect.die("unexpected removal") });
        expect(
          yield* deregisterManagedRelayEnvironment(registry, {
            accountId: "account-1",
            environment,
          }).pipe(Effect.provideService(ManagedRelay.ManagedRelayClient, legacy.client)),
        ).toEqual({ outcome: "unsupported" });
        expect(legacy.calls).toEqual({ removals: [], lists: 0, unlinks: 0 });

        const previousRelay = relayFake({ removal: Effect.fail(failed({ status: 404 })) });
        expect(
          yield* deregisterManagedRelayEnvironment(registry, input).pipe(
            Effect.provideService(ManagedRelay.ManagedRelayClient, previousRelay.client),
          ),
        ).toEqual({ outcome: "unsupported" });
        expect(previousRelay.calls.removals).toHaveLength(1);
        expect(previousRelay.calls.lists).toBe(0);
        expect(previousRelay.calls.unlinks).toBe(0);
      }),
    );

    it.effect("reads the list once after an ambiguous failure and never resends", () =>
      Effect.gen(function* () {
        setSession();
        const cause = failed({ status: 503, traceId: "trace-ambiguous" });
        const cases = [
          { listed: Effect.succeed([]), outcome: "absent_cleanup_unknown" },
          { listed: Effect.succeed([bound]), outcome: "still_listed" },
          {
            listed: Effect.succeed([{ ...bound, registrationId: "registration-2" }]),
            outcome: "stale",
          },
          { listed: Effect.succeed([environment]), outcome: "stale" },
          { listed: Effect.fail(failed({ status: 503 })), outcome: "unconfirmed" },
        ] as const;
        for (const { listed, outcome } of cases) {
          const fake = relayFake({ removal: Effect.fail(cause), listed });
          const value = yield* deregisterManagedRelayEnvironment(registry, input).pipe(
            Effect.provideService(ManagedRelay.ManagedRelayClient, fake.client),
          );
          expect(value.outcome).toBe(outcome);
          if (outcome !== "stale") expect(value).toEqual({ outcome, cause });
          expect(fake.calls.removals).toHaveLength(1);
          expect(fake.calls.lists).toBe(1);
          expect(fake.calls.unlinks).toBe(0);
        }

        const ambiguous = [
          failed({ transportFailed: true }),
          failed({
            relayError: new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId: "trace-internal",
            }),
          }),
          failed({ status: 200 }),
          new ManagedRelay.ManagedRelayRequestTimeoutError({
            activity: "Relay environment unlinking",
            timeoutMs: 10_000,
            traceId: null,
          }),
        ];
        for (const error of ambiguous) {
          const fake = relayFake({ removal: Effect.fail(error), listed: Effect.succeed([]) });
          expect(
            yield* deregisterManagedRelayEnvironment(registry, input).pipe(
              Effect.provideService(ManagedRelay.ManagedRelayClient, fake.client),
            ),
          ).toEqual({ outcome: "absent_cleanup_unknown", cause: error });
          expect(fake.calls.removals).toHaveLength(1);
        }
      }),
    );

    it.effect("fails on a definite rejection without reading the list", () =>
      Effect.gen(function* () {
        setSession();
        for (const error of [
          failed({
            relayError: new RelayAuthInvalidError({
              code: "auth_invalid",
              reason: "invalid_bearer",
              traceId: "trace-auth",
            }),
          }),
          failed({ status: 403 }),
        ]) {
          const fake = relayFake({ removal: Effect.fail(error) });
          const failure = yield* deregisterManagedRelayEnvironment(registry, input).pipe(
            Effect.provideService(ManagedRelay.ManagedRelayClient, fake.client),
            Effect.flip,
          );
          expect(failure).toBe(error);
          expect(fake.calls).toMatchObject({ lists: 0, unlinks: 0 });
        }
      }),
    );

    it.effect("fails without a session for the bound account or a token", () =>
      Effect.gen(function* () {
        const fake = relayFake({ removal: Effect.die("unexpected removal") });
        const run = deregisterManagedRelayEnvironment(registry, input).pipe(
          Effect.provideService(ManagedRelay.ManagedRelayClient, fake.client),
          Effect.flip,
        );
        expect(yield* run).toBeInstanceOf(ManagedRelaySessionError);

        setManagedRelaySession(registry, {
          accountId: "account-2",
          readClerkToken: () => Promise.resolve("clerk-token"),
        });
        expect(yield* run).toBeInstanceOf(ManagedRelaySessionError);

        setManagedRelaySession(registry, {
          accountId: "account-1",
          readClerkToken: () => Promise.resolve(null),
        });
        expect(yield* run).toBeInstanceOf(ManagedRelaySessionError);
        expect(fake.calls).toEqual({ removals: [], lists: 0, unlinks: 0 });
      }),
    );

    it.effect("reports no result for the old account when it changes mid-flight", () =>
      Effect.gen(function* () {
        const switchAccount = Effect.sync(() =>
          setManagedRelaySession(registry, {
            accountId: "account-2",
            readClerkToken: () => Promise.resolve("other-token"),
          }),
        );

        setSession();
        const revoked = relayFake({ removal: switchAccount.pipe(Effect.as("revoked" as const)) });
        expect(
          yield* deregisterManagedRelayEnvironment(registry, input).pipe(
            Effect.provideService(ManagedRelay.ManagedRelayClient, revoked.client),
            Effect.flip,
          ),
        ).toBeInstanceOf(ManagedRelaySessionError);

        setSession();
        const cause = failed({ status: 502 });
        const ambiguous = relayFake({
          removal: switchAccount.pipe(Effect.andThen(Effect.fail(cause))),
          listed: Effect.succeed([]),
        });
        expect(
          yield* deregisterManagedRelayEnvironment(registry, input).pipe(
            Effect.provideService(ManagedRelay.ManagedRelayClient, ambiguous.client),
          ),
        ).toEqual({ outcome: "unconfirmed", cause });
        expect(ambiguous.calls.lists).toBe(0);
        expect(ambiguous.calls.unlinks).toBe(0);
      }),
    );
  });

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
