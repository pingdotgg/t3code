import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type RelayHostRequest,
  type RelayClientDeviceRecord,
  type RelayClientEnvironmentRecord,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, vi } from "vite-plus/test";

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import { hostRequestNotice, hostRequestPollMs } from "./hostRequestNotice.ts";
import * as ManagedRelay from "./managedRelay.ts";
import {
  createManagedRelaySession,
  deregisterManagedRelayEnvironment,
  ManagedRelaySessionError,
  managedRelaySessionAtom,
  setManagedRelaySession,
} from "./managedRelayState.ts";
import { switchConnectTunnel } from "./tunnelSwitch.ts";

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
  directAccess: true,
  tunnelActive: true,
  routes: [],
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
    createConnectGrant: () => Effect.die("unused"),
    verifyConnectGrant: () => Effect.die("unused"),
    turnOffEnvironmentTunnel: () => Effect.die("unused"),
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

// A phone that locks mid-swap never hears back. The old tunnel can be the only way to its machine.
it.effect.each([
  {
    name: "turns the old tunnel off once the new one is online",
    status: "online",
    result: { _tag: "Switched" },
    off: [environment.environmentId],
  },
  {
    name: "keeps the old tunnel while the new one is offline",
    status: "offline",
    result: { _tag: "ConnectTunnelError" },
    off: [],
  },
] as const)("a swap whose answer is lost $name", ({ status, result, off }) =>
  Effect.gen(function* () {
    setSession();
    const turnedOff: string[] = [];
    const prepared = yield* SubscriptionRef.make(
      Option.some({
        httpBaseUrl: "http://192.168.1.20:3773",
        httpAuthorization: { _tag: "Bearer", token: "token" },
      }),
    );
    const environments = {
      run: (environmentId, effect) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, {
          target: { environmentId },
          prepared,
        } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
    } as Pick<
      EnvironmentRegistry.EnvironmentRegistry["Service"],
      "run"
    > as EnvironmentRegistry.EnvironmentRegistry["Service"];
    const swap = yield* switchConnectTunnel(registry, {
      accountId: "account-1",
      environmentId: EnvironmentId.make("environment-2"),
      enabled: true,
      insteadOf: environment.environmentId,
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
          Layer.succeed(
            ManagedRelay.ManagedRelayClient,
            createClient({
              getEnvironmentStatus: ({ environmentId }) =>
                Effect.succeed({
                  environmentId,
                  endpoint: environment.endpoint,
                  status,
                  checkedAt: environment.linkedAt,
                }),
              turnOffEnvironmentTunnel: ({ environmentId }) =>
                Effect.sync(() => {
                  turnedOff.push(environmentId);
                  return { ok: true };
                }),
            }),
          ),
          layerRemoteHttpClient(() => Promise.reject(new TypeError("Network request failed"))),
        ),
      ),
      Effect.catch(Effect.succeed),
      Effect.forkChild,
    );
    yield* TestClock.adjust("2 minutes");
    expect(yield* Fiber.join(swap)).toMatchObject(result);
    expect(turnedOff).toEqual(off);
  }),
);

describe("hostRequestNotice", () => {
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

  const now = Date.parse(first.createdAt);
  const state = { mutedUntil: 0, review: null, approval: null };

  it("pins approval to the reviewed key and snapshot until withdrawn", () => {
    const reviewing = { ...state, review: first };
    const notice = hostRequestNotice(reviewing, [newer, { ...first }], now);
    expect(notice?.request).toBe(first);
    expect(notice).toMatchObject({
      kind: "review",
      code: expect.stringMatching(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u),
    });
    expect(hostRequestPollMs(reviewing, notice, now)).toBe(10_000);
    expect(hostRequestNotice(reviewing, [newer], now)).toEqual({ kind: "toast", request: newer });
    expect(
      hostRequestNotice(reviewing, [{ ...first, environmentPublicKey: "YWJk" }], now)?.kind,
    ).toBe("toast");
    expect(hostRequestNotice({ ...state, review: newer }, [newer], now)).toMatchObject({
      kind: "review",
      code: null,
    });
  });

  it("skips a stale approval and requests filed during a mute even after it ends", () => {
    const approved = { ...state, approval: { requestId: first.requestId, at: now } };
    const next = hostRequestNotice(approved, [first, newer], now);
    expect(next).toEqual({ kind: "toast", request: newer });
    expect(hostRequestPollMs(approved, next, now)).toBe(10_000);
    expect(hostRequestPollMs(approved, next, now + 4 * 60_000)).toBe(60_000);
    expect(hostRequestNotice({ ...state, mutedUntil: now + 1 }, [first], now + 2)).toBeNull();
  });
});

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
