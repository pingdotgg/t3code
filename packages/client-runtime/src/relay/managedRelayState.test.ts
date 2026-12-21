import { EnvironmentId } from "@t3tools/contracts";
import {
  type RelayClientDeviceRecord,
  type RelayClientEnvironmentRecord,
  type RelayHostRequest,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, vi } from "vite-plus/test";

import * as ManagedRelay from "./managedRelay.ts";
import {
  createManagedRelayQueryManager,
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

  it.effect(
    "keeps a join prompt on the machine being verified and leaves deferred requests in Settings",
    () =>
      Effect.gen(function* () {
        const first: RelayHostRequest = {
          requestId: "hr_1234567890abcdef",
          environmentId: environment.environmentId,
          environmentPublicKey: "YWJj",
          hostKeyThumbprint: "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0",
          reported: { hostName: "studio", platform: "linux", arch: "x64", version: "1" },
          status: "pending",
          managedTunnelsEnabled: true,
          observed: null,
          createdAt: environment.linkedAt,
          lastSeenAt: environment.linkedAt,
          expiresAt: "2099-01-01T00:00:00.000Z",
          decidedAt: null,
        };
        const newer = {
          ...first,
          requestId: "hr_1234567890abcdef2",
          environmentId: EnvironmentId.make("environment-2"),
          hostKeyThumbprint: "mismatch",
        };
        let requests = [first];
        const relay = createClient({ listHostRequests: () => Effect.succeed(requests) });
        const cutoffs = new Map<string, number>();
        const makeQueries = () =>
          createManagedRelayQueryManager(
            Atom.runtime(Layer.succeed(ManagedRelay.ManagedRelayClient, relay)),
            {
              desktopHostRequests: {
                readMuteUntil: (id) => cutoffs.get(id) ?? 0,
                writeMuteUntil: (id, until) => cutoffs.set(id, until),
              },
            },
          );
        const queries = makeQueries();
        const notice = queries.hostRequestPromptAtom(null);
        const prompt = () => registry.get(notice);
        const unmount = registry.mount(notice);
        expect(prompt()).toBeNull();
        setSession();
        const settings = queries.hostRequestsAtom("account-1");
        const read = AtomRegistry.getResult(registry, settings, { suspendOnWaiting: true });
        yield* read;
        expect(prompt()?.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u);

        const review = queries.hostRequestPromptAtom(prompt());
        unmount();
        requests = [newer, { ...first }];
        queries.refreshHostRequests(registry, "account-1");
        yield* read;
        expect(registry.get(review)?.request.requestId).toBe(first.requestId);
        registry.get(review)?.dismiss();
        registry.mount(notice);
        expect(prompt()).toBeNull();
        const cutoff = cutoffs.get("account-1") ?? 0;
        requests = [
          { ...newer, createdAt: DateTime.formatIso(DateTime.makeUnsafe(cutoff - 1)) },
          { ...first },
        ];
        queries.refreshHostRequests(registry, "account-1");
        expect(yield* read).toEqual(requests);
        expect(prompt()).toBeNull();

        resetRegistry();
        setSession();
        const restarted = makeQueries();
        const restored = restarted.hostRequestPromptAtom(null);
        registry.mount(restored);
        const reload = AtomRegistry.getResult(registry, restarted.hostRequestsAtom("account-1"), {
          suspendOnWaiting: true,
        });
        expect(yield* reload).toEqual(requests);
        expect(registry.get(restored)).toBeNull();
        requests = [{ ...newer, createdAt: DateTime.formatIso(DateTime.makeUnsafe(cutoff + 1)) }];
        restarted.refreshHostRequests(registry, "account-1");
        yield* reload;
        expect(registry.get(restored)?.request.requestId).toBe(newer.requestId);
        expect(registry.get(restored)?.code).toBeNull();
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
