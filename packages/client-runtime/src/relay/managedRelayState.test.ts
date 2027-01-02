import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type RelayHostRequest,
  type RelayClientDeviceRecord,
  type RelayClientEnvironmentRecord,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, vi } from "vite-plus/test";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import { RelayConnectionTarget } from "../connection/model.ts";
import { hostRequestNotice, hostRequestPollMs } from "./hostRequestNotice.ts";
import * as ManagedRelay from "./managedRelay.ts";
import {
  createManagedRelaySession,
  createSignInReader,
  deregisterManagedRelayEnvironment,
  managedRelayCredentialWakeups,
  ManagedRelaySessionError,
  managedRelaySessionAtom,
  setManagedRelaySession,
} from "./managedRelayState.ts";
import { createRelaySessionRestore } from "./relaySessionRestore.ts";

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
    connectWithSavedAccess: () => Effect.die("unused"),
    enrollDevice: () => Effect.die("unused"),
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

describe("createRelaySessionRestore", () => {
  afterEach(resetRegistry);
  const relayMachine = {
    enabled: true,
    target: new RelayConnectionTarget({ environmentId: environment.environmentId, label: "Desk" }),
  } as ConnectionCatalogEntry;
  const launch = (saved: string | null) => {
    let account: string | null = saved;
    const restore = createRelaySessionRestore(registry, {
      get: () => account,
      set: (next) => {
        account = next;
      },
      remove: () => {
        account = null;
      },
    });
    return { restore, saved: () => account };
  };

  it.effect("keeps the restored session when Clerk names the same account", () =>
    Effect.gen(function* () {
      const { restore } = launch("user-1");
      expect(restore.restore([relayMachine])).toBe(true);
      const restored = registry.get(managedRelaySessionAtom);
      expect(restored?.accountId).toBe("user-1");

      // A connect that needs a new token waits for Clerk's reader.
      const token = yield* Effect.forkChild(restored!.readClerkToken());
      yield* Effect.yieldNow;
      let reads = 0;
      setManagedRelaySession(registry, {
        accountId: "user-1",
        readClerkToken: restore.remember("user-1", async () => {
          reads += 1;
          return clerkToken(3_600);
        }),
      });
      const first = yield* Fiber.join(token);
      expect(registry.get(managedRelaySessionAtom)).toBe(restored);
      // The read that waited for Clerk counts, so the next connect does not read again.
      expect(yield* restored!.readClerkToken()).toBe(first);
      expect(reads).toBe(1);
    }),
  );

  it.effect("never hands another account's token to the restored one", () =>
    Effect.gen(function* () {
      const { restore, saved } = launch("user-1");
      restore.restore([relayMachine]);
      const token = yield* Effect.forkChild(
        registry.get(managedRelaySessionAtom)!.readClerkToken(),
      );
      yield* Effect.yieldNow;
      restore.remember("user-2", async () => "token-2");
      expect(yield* Fiber.join(token)).toBeNull();
      expect(saved()).toBe("user-2");

      restore.forget();
      expect(saved()).toBeNull();
      expect(restore.restore([relayMachine])).toBe(false);
    }),
  );

  it.effect("gives the restored session Clerk's readers as soon as Clerk names its account", () =>
    Effect.gen(function* () {
      const { restore } = launch("user-1");
      restore.restore([relayMachine]);
      const restored = registry.get(managedRelaySessionAtom)!;
      const token = yield* Effect.forkChild(restored.readClerkToken());
      yield* Effect.yieldNow;
      // The account is not prepared yet, which can take a while or fail.
      restore.observe("user-1", {
        readClerkToken: async () => "token-1",
        readSignIn: () => ({ id: "sign-in-1", readToken: async () => null }),
      });
      expect(yield* Fiber.join(token)).toBe("token-1");
      expect(Option.getOrNull(yield* restored.signIn)?.id).toBe("sign-in-1");
      expect(registry.get(managedRelaySessionAtom)).toBe(restored);

      restore.observe("user-2", { readClerkToken: async () => "token-2" });
      expect(registry.get(managedRelaySessionAtom)).toBeNull();
      expect(yield* restored.readClerkToken()).toBeNull();
    }),
  );

  it("drops the restored account as soon as Clerk names another", () => {
    const { restore, saved } = launch("user-1");
    restore.restore([relayMachine]);
    // Preparing the new account comes after this, and can fail.
    restore.observe("user-2");
    expect(registry.get(managedRelaySessionAtom)).toBeNull();
    expect(saved()).toBeNull();
  });

  it("does not restore an account once Clerk has named one", () => {
    const { restore } = launch("user-1");
    restore.observe("user-2");
    expect(restore.restore([relayMachine])).toBe(false);
    expect(registry.get(managedRelaySessionAtom)).toBeNull();
  });

  it.effect("wakes connections again once Clerk can give the restored account tokens", () =>
    Effect.gen(function* () {
      const { restore } = launch("user-1");
      const wakeups: Array<string> = [];
      yield* managedRelayCredentialWakeups(registry).pipe(
        Stream.runForEach((reason) => Effect.sync(() => wakeups.push(reason))),
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      restore.restore([relayMachine]);
      yield* TestClock.adjust("1 second");
      expect(wakeups).toEqual(["credentials-loaded"]);

      const readClerkToken = async () => "token-1";
      for (const _ of ["Clerk loads", "Clerk emits again"]) {
        setManagedRelaySession(registry, {
          accountId: "user-1",
          readClerkToken: restore.remember("user-1", readClerkToken),
        });
        yield* TestClock.adjust("1 second");
      }
      expect(wakeups).toEqual(["credentials-loaded", "credentials-loaded"]);
    }),
  );
});

describe("createManagedRelayQueryManager", () => {
  afterEach(resetRegistry);

  it.effect("deregisters only the link the user saw, on the account they saw it on", () =>
    Effect.gen(function* () {
      const unlinkEnvironment = vi.fn(() => Effect.succeed({ ok: false }));
      setSession();
      const deregister = (accountId: string) =>
        deregisterManagedRelayEnvironment(registry, {
          accountId,
          environmentId: environment.environmentId,
          linkedAt: environment.linkedAt,
        }).pipe(
          Effect.provideService(
            ManagedRelay.ManagedRelayClient,
            createClient({ unlinkEnvironment }),
          ),
          Effect.flip,
        );

      expect(yield* deregister("previous-account")).toBeInstanceOf(ManagedRelaySessionError);
      expect(unlinkEnvironment).not.toHaveBeenCalled();

      // Linked again while the confirmation was open: the relay keeps the new link.
      expect(yield* deregister("account-1")).toBeInstanceOf(ManagedRelaySessionError);
      expect(unlinkEnvironment).toHaveBeenCalledWith(
        expect.objectContaining({ linkedAt: environment.linkedAt }),
      );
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

  it("names a sign-in only from a token that carries one, and hands on no other kind", async () => {
    const jwt = (claims: object) =>
      [JSON.stringify({ alg: "RS256" }), JSON.stringify(claims), "signature"]
        .map((part) => Base64Url.encode(part))
        .join(".");
    const plain = jwt({ sub: "user-1", sid: "sess_1" });
    let token: string | null = jwt({ sub: "user-1", aud: "relay" });
    const reader = createSignInReader(async () => token);
    expect(await reader.prepare()).toBeNull();
    expect(reader.readSignIn()).toBeNull();
    token = plain;
    await reader.prepare();
    const signIn = reader.readSignIn();
    expect(signIn?.id).toBe("sess_1");
    expect(await signIn?.readToken()).toBe(plain);
    token = jwt({ sub: "user-1", aud: "relay" });
    expect(await signIn?.readToken()).toBeNull();
  });
});
