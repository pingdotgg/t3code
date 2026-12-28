import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts/environment";
import {
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type DesktopBridge,
  type DesktopEnvironmentBootstrap,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts/ipc";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { afterEach, vi } from "vite-plus/test";
import { RemoteEnvironmentAuthorization } from "@t3tools/client-runtime/authorization";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
} from "@t3tools/client-runtime/connection";

import * as Runtime from "../lib/runtime.ts";
import {
  canRetainCachedPlatformRegistrationAfterRefreshFailure,
  canReuseCachedPlatformRegistration,
  createOnlinePathChangeTracker,
  createWebVisibilityWakeupTracker,
  isRejectedSecondaryBootstrap,
  layer as connectionPlatformLayer,
  loadPrimaryConnectionRegistration,
  loadSecondaryConnectionRegistration,
  nextRejectedSecondaryBootstrap,
  prepareDesktopSshEnvironment,
  provisionDesktopSshEnvironment,
  refreshDesktopPrimaryBearerToken,
  resolveDesktopPrimaryBearerToken,
  secondaryRegistrationsToRetainAfterTopologyRead,
} from "./platform.ts";
import { APP_VERSION } from "../branding.ts";

const TARGET: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "devbox.example.test",
  username: "developer",
  port: 22,
};

const SSH_BOOTSTRAP = {
  target: TARGET,
  httpBaseUrl: "http://127.0.0.1:3201/",
  wsBaseUrl: "ws://127.0.0.1:3201/",
  pairingToken: "abandoned-token",
};

function pendingSetup() {
  let resolve!: (bootstrap: DesktopSshEnvironmentBootstrap) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<DesktopSshEnvironmentBootstrap>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeBridge(
  calls: string[],
  options?: {
    readonly failDescriptor?: boolean;
    readonly savedTokenRejected?: boolean;
    readonly savedTokenPermissions?: ReadonlyArray<string>;
  },
): DesktopBridge {
  return {
    getClientPlatform: () => "linux",
    getLocalEnvironmentEnabled: () => true,
    ensureSshEnvironment: async (
      target: DesktopSshEnvironmentTarget,
      ensureOptions?: { issuePairingToken?: boolean; claimTunnel?: boolean },
    ) => {
      calls.push("ensure");
      return {
        target,
        httpBaseUrl: "http://127.0.0.1:3201/",
        wsBaseUrl: "ws://127.0.0.1:3201/",
        pairingToken: ensureOptions?.issuePairingToken === true ? "pairing-token" : null,
        ...(ensureOptions?.claimTunnel === true ? { tunnelClaim: "claim" } : {}),
      };
    },
    releaseSshTunnelClaim: async (claim: string) => {
      calls.push(`release:${claim}`);
    },
    disconnectSshEnvironment: async () => {
      calls.push("disconnect");
    },
    fetchSshSessionState: async () => {
      calls.push("session");
      return {
        authenticated: options?.savedTokenRejected !== true,
        permissions: options?.savedTokenPermissions ?? AuthStandardClientScopes,
      };
    },
    fetchSshEnvironmentDescriptor: async () => {
      calls.push("descriptor");
      if (options?.failDescriptor === true) {
        throw new Error("descriptor unavailable");
      }
      return {
        environmentId: EnvironmentId.make("environment-ssh"),
        label: "SSH environment",
        platform: {
          os: "linux",
          arch: "x64",
        },
        serverVersion: "0.0.0-test",
        capabilities: {
          repositoryIdentity: true,
        },
      };
    },
    bootstrapSshBearerSession: async () => {
      calls.push("token");
      return {
        access_token: "bearer-token",
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: 3_600,
        scope: AuthStandardClientScopes.join(" "),
      };
    },
  } as unknown as DesktopBridge;
}

describe("desktop SSH pairing", () => {
  it.effect(
    "releases the tunnel without consuming the credential when adding a route to a different machine",
    () =>
      Effect.gen(function* () {
        const calls: string[] = [];

        const error = yield* provisionDesktopSshEnvironment(
          makeBridge(calls),
          TARGET,
          EnvironmentId.make("some-other-machine"),
          true,
        ).pipe(Effect.flip);

        expect(error).toMatchObject({ reason: "configuration" });
        expect(calls).toEqual(["ensure", "descriptor", "release:claim"]);
      }),
  );

  it.effect.each(["fetchSshEnvironmentDescriptor"] as const)(
    "releases the tunnel when interrupted during %s",
    (operation) =>
      Effect.gen(function* () {
        const calls: string[] = [];
        const bridge = makeBridge(calls);
        const reached = Promise.withResolvers<void>();
        vi.spyOn(bridge, operation).mockImplementation(() => {
          reached.resolve();
          return new Promise<never>(() => {});
        });
        const pending = yield* Effect.forkChild(
          provisionDesktopSshEnvironment(bridge, TARGET, undefined, true),
        );
        yield* Effect.promise(() => reached.promise);
        yield* Fiber.interrupt(pending);
        expect(calls.at(-1)).toBe("release:claim");
      }),
  );

  it.effect("exchanges one setup credential after repeated interrupted provisions", () =>
    Effect.gen(function* () {
      const bridge = makeBridge([]);
      const setup = pendingSetup();
      const ensure = vi.spyOn(bridge, "ensureSshEnvironment").mockReturnValue(setup.promise);
      const exchange = vi.spyOn(bridge, "bootstrapSshBearerSession");
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const interrupted = yield* Effect.forkChild(
          provisionDesktopSshEnvironment(bridge, TARGET),
          { startImmediately: true },
        );
        yield* Fiber.interrupt(interrupted);
      }

      const retry = yield* Effect.forkChild(provisionDesktopSshEnvironment(bridge, TARGET), {
        startImmediately: true,
      });
      setup.resolve(SSH_BOOTSTRAP);
      const provisioned = yield* Fiber.join(retry);

      expect(provisioned.bearerToken).toBe("bearer-token");
      expect(ensure).toHaveBeenCalledExactlyOnceWith(TARGET, { issuePairingToken: true });
      expect(exchange).toHaveBeenCalledExactlyOnceWith(
        SSH_BOOTSTRAP.httpBaseUrl,
        "abandoned-token",
      );
    }),
  );

  it.effect("starts fresh after an abandoned setup settles in success or failure", () =>
    Effect.gen(function* () {
      for (const outcome of ["success", "failure"]) {
        const bridge = makeBridge([]);
        const setup = pendingSetup();
        const ensure = vi.spyOn(bridge, "ensureSshEnvironment").mockReturnValueOnce(setup.promise);
        const exchange = vi.spyOn(bridge, "bootstrapSshBearerSession");
        const interrupted = yield* Effect.forkChild(
          provisionDesktopSshEnvironment(bridge, TARGET),
          { startImmediately: true },
        );
        yield* Fiber.interrupt(interrupted);
        if (outcome === "success") setup.resolve(SSH_BOOTSTRAP);
        else setup.reject(new Error("remote launch failed"));
        yield* Effect.promise(() =>
          setup.promise.then(
            () => undefined,
            () => undefined,
          ),
        );

        const provisioned = yield* provisionDesktopSshEnvironment(bridge, TARGET);

        expect(provisioned.bearerToken).toBe("bearer-token");
        expect(ensure).toHaveBeenCalledTimes(2);
        expect(exchange).toHaveBeenCalledExactlyOnceWith(
          SSH_BOOTSTRAP.httpBaseUrl,
          "pairing-token",
        );
      }
    }),
  );

  const failPairing = (serverVersion: string, message: string) => {
    const bridge = makeBridge([]);
    const fetchDescriptor = bridge.fetchSshEnvironmentDescriptor;
    vi.spyOn(bridge, "fetchSshEnvironmentDescriptor").mockImplementation(async (url) => ({
      ...(await fetchDescriptor(url)),
      serverVersion,
    }));
    vi.spyOn(bridge, "bootstrapSshBearerSession").mockRejectedValue(new Error(message));
    return provisionDesktopSshEnvironment(bridge, TARGET).pipe(Effect.flip);
  };
  const PAIRING_500 =
    "[ssh_http:500] SSH remote API request failed during bootstrap-bearer-session.";

  it.effect("blocks with both versions when a server on another build rejects pairing", () =>
    Effect.gen(function* () {
      const error = yield* failPairing("0.0.46-nightly.20261004.2652", PAIRING_500);

      expect(error).toBeInstanceOf(ConnectionBlockedError);
      expect(error.detail).toContain("0.0.46-nightly.20261004.2652");
      expect(error.detail).toContain(APP_VERSION);
    }),
  );

  it.effect("keeps retrying pairing failures that are not a version mismatch", () =>
    Effect.gen(function* () {
      expect(yield* failPairing(APP_VERSION, PAIRING_500)).toBeInstanceOf(ConnectionTransientError);
      expect(
        yield* failPairing(
          "0.0.46-nightly.20261004.2652",
          "SSH remote API request failed during bootstrap-bearer-session.",
        ),
      ).toBeInstanceOf(ConnectionTransientError);
    }),
  );

  it.effect("reconnects with the saved token while it holds every standard scope", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const bridge = makeBridge(calls);
      const ensure = vi.spyOn(bridge, "ensureSshEnvironment");
      const prepared = yield* prepareDesktopSshEnvironment(bridge, {
        target: TARGET,
        expectedEnvironmentId: EnvironmentId.make("environment-ssh"),
        bearerToken: "saved-token",
      });

      expect(prepared.bearerToken).toBe("saved-token");
      expect(ensure).toHaveBeenCalledExactlyOnceWith(TARGET, { issuePairingToken: false });
      expect(calls).toEqual(["ensure", "descriptor", "session"]);
    }),
  );

  it.effect("pairs again when the host no longer accepts the saved token", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const prepared = yield* prepareDesktopSshEnvironment(
        makeBridge(calls, { savedTokenRejected: true }),
        {
          target: TARGET,
          expectedEnvironmentId: EnvironmentId.make("environment-ssh"),
          bearerToken: "saved-token",
        },
      );

      expect(prepared.bearerToken).toBe("bearer-token");
      expect(calls).toEqual(["ensure", "descriptor", "session", "ensure", "descriptor", "token"]);
    }),
  );

  it.effect("pairs again when the saved token predates a standard scope", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const prepared = yield* prepareDesktopSshEnvironment(
        makeBridge(calls, {
          savedTokenPermissions: ["orchestration:read", "orchestration:operate"],
        }),
        {
          target: TARGET,
          expectedEnvironmentId: EnvironmentId.make("environment-ssh"),
          bearerToken: "saved-token",
        },
      );

      expect(prepared.bearerToken).toBe("bearer-token");
      expect(calls).toEqual(["ensure", "descriptor", "session", "ensure", "descriptor", "token"]);
    }),
  );

  it.effect("stops before sending the saved token or pairing on a different machine", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const error = yield* prepareDesktopSshEnvironment(makeBridge(calls), {
        target: TARGET,
        expectedEnvironmentId: EnvironmentId.make("some-other-machine"),
        bearerToken: "saved-token",
      }).pipe(Effect.flip);

      expect(error).toMatchObject({ reason: "configuration" });
      expect(calls).toEqual(["ensure", "descriptor"]);
    }),
  );
});

describe("desktop-local bearer cache", () => {
  const registration = {} as never;

  it("retains only unexpired secondaries after a topology read failure", () => {
    const valid = {
      expiresAtEpochMs: 20_000,
      signature: "valid-secondary",
      registration,
      refreshAtEpochMs: 15_000,
    };
    const previous = new Map([
      ["valid-secondary", valid],
      [
        "expired-secondary",
        {
          expiresAtEpochMs: 10_000,
          signature: "expired-secondary",
          registration,
          refreshAtEpochMs: 5_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Failure", cause: new Error("IPC unavailable") },
        10_000,
      ),
    ).toEqual(new Map([["valid-secondary", valid]]));
  });

  it("treats a successful empty topology as authoritative removal", () => {
    const previous = new Map([
      [
        "secondary",
        {
          expiresAtEpochMs: 20_000,
          signature: "secondary",
          registration,
          refreshAtEpochMs: 15_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Success", primary: null, secondaries: [] },
        10_000,
      ),
    ).toEqual(new Map());
  });
});

describe("rejected desktop-local bootstrap tokens", () => {
  it("retries at once when the token or endpoint changes", () => {
    const rejected = nextRejectedSecondaryBootstrap(undefined, "http://a|ws://a|old-token", 0);

    expect(isRejectedSecondaryBootstrap(rejected, "http://a|ws://a|new-token", 1)).toBe(false);
    expect(isRejectedSecondaryBootstrap(rejected, "http://b|ws://b|old-token", 1)).toBe(false);
    expect(isRejectedSecondaryBootstrap(undefined, "http://a|ws://a|old-token", 1)).toBe(false);
    expect(nextRejectedSecondaryBootstrap(rejected, "http://a|ws://a|new-token", 1).delayMs).toBe(
      60_000,
    );
  });
});

describe("desktop-local bearer cache across token changes", () => {
  it("keeps a live bearer when only the bootstrap token rotates", () => {
    const cached = {
      signature: "http://a|ws://a",
      registration: {} as never,
      expiresAtEpochMs: 20_000,
      refreshAtEpochMs: 15_000,
    };

    expect(canReuseCachedPlatformRegistration(cached, "http://a|ws://a", 10_000)).toBe(true);
    expect(
      canRetainCachedPlatformRegistrationAfterRefreshFailure(cached, "http://a|ws://a", 16_000),
    ).toBe(true);
    expect(canReuseCachedPlatformRegistration(cached, "http://b|ws://b", 10_000)).toBe(false);
  });
});

describe("desktop primary bearer refresh", () => {
  const PRIMARY_BOOTSTRAP: DesktopEnvironmentBootstrap = {
    id: PRIMARY_LOCAL_ENVIRONMENT_ID,
    label: "Local",
    httpBaseUrl: "http://127.0.0.1:3773",
    wsBaseUrl: "ws://127.0.0.1:3773",
    bootstrapToken: "desktop-bootstrap-token",
  };

  function installDesktopWindow(
    getLocalEnvironmentBootstraps: () => readonly DesktopEnvironmentBootstrap[],
    getLocalEnvironmentBearerToken: DesktopBridge["getLocalEnvironmentBearerToken"] = async () =>
      "desktop-bearer-token",
  ) {
    vi.stubGlobal("window", {
      location: { origin: "t3code://app", href: "t3code://app/" },
      desktopBridge: {
        getLocalEnvironmentEnabled: () => true,
        getLocalEnvironmentBootstraps,
        getLocalEnvironmentBearerToken,
      } as unknown as DesktopBridge,
    });
  }

  it.effect("returns the cached bearer token immediately without an upfront session request", () =>
    Effect.gen(function* () {
      const fetchMock = vi.fn(async () => new Response(null, { status: 500 }));
      vi.stubGlobal("fetch", fetchMock);
      const getBearerToken = vi.fn(async () => "desktop-bearer-token-1");
      installDesktopWindow(() => [PRIMARY_BOOTSTRAP], getBearerToken);

      expect(yield* resolveDesktopPrimaryBearerToken()).toEqual(
        Option.some("desktop-bearer-token-1"),
      );
      expect(getBearerToken).toHaveBeenCalledExactlyOnceWith();
      expect(fetchMock).not.toHaveBeenCalled();
    }),
  );

  it.effect("refreshes a rejected primary bearer token reactively through desktopBridge", () =>
    Effect.gen(function* () {
      let currentToken = "desktop-bearer-token-1";
      const getBearerToken = vi.fn(async (rejectedToken?: string) => {
        if (rejectedToken === currentToken) currentToken = "desktop-bearer-token-2";
        return currentToken;
      });
      installDesktopWindow(() => [PRIMARY_BOOTSTRAP], getBearerToken);

      expect(yield* resolveDesktopPrimaryBearerToken()).toEqual(
        Option.some("desktop-bearer-token-1"),
      );
      expect(yield* refreshDesktopPrimaryBearerToken("desktop-bearer-token-1")).toEqual(
        Option.some("desktop-bearer-token-2"),
      );
      expect(getBearerToken.mock.calls).toEqual(
        [[undefined], ["desktop-bearer-token-1"]].map(([arg]) => (arg === undefined ? [] : [arg])),
      );
    }),
  );

  it.effect("returns none from reactive refresh when no desktop bridge is present", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {
        location: { origin: "https://app.t3.codes", href: "https://app.t3.codes/" },
      });

      expect(yield* refreshDesktopPrimaryBearerToken("desktop-bearer-token-1")).toEqual(
        Option.none(),
      );
    }),
  );
});

describe("platform registration descriptor seeding", () => {
  const DESCRIPTOR: ExecutionEnvironmentDescriptor = {
    environmentId: EnvironmentId.make("environment-primary"),
    label: "Primary",
    platform: {
      os: "linux",
      arch: "x64",
    },
    serverVersion: "0.0.0-test",
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    capabilities: {
      repositoryIdentity: true,
    },
  };

  function installBrowserGlobals(origin: string) {
    vi.stubGlobal("window", {
      location: { origin, href: `${origin}/` },
      addEventListener: () => {},
      removeEventListener: () => {},
      localStorage: { getItem: () => null, setItem: () => {} },
    });
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: () => {},
      removeEventListener: () => {},
      hasFocus: () => true,
    });
    vi.stubGlobal("navigator", {
      userAgent: "TestAgent",
      platform: "Linux",
      maxTouchPoints: 0,
      onLine: true,
    });
  }

  function makeRealAuthorizationLayer() {
    const providedPlatform = connectionPlatformLayer.pipe(Layer.provide(Runtime.layer));
    return RemoteEnvironmentAuthorization.layerWithOptions().pipe(
      Layer.provideMerge(Layer.mergeAll(Runtime.layer, providedPlatform)),
    );
  }

  it.effect(
    "seeds checked descriptors so loopback primary and secondary connects skip duplicate descriptor fetches",
    () =>
      Effect.gen(function* () {
        installBrowserGlobals("http://127.0.0.1:3773");
        const descriptorFetches: string[] = [];
        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: RequestInfo | URL) => {
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith("/.well-known/t3/environment")) {
              descriptorFetches.push(url);
              return Response.json(DESCRIPTOR);
            }
            if (url.includes("/api/auth/websocket-ticket")) {
              return Response.json({
                ticket: "ws-ticket",
                expiresAt: "2099-01-01T00:00:00.000Z",
              });
            }
            return Response.json({
              access_token: "secondary-bearer-token",
              issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
              token_type: "Bearer",
              expires_in: 3_600,
              scope: AuthStandardClientScopes.join(" "),
            });
          }),
        );

        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

          yield* loadPrimaryConnectionRegistration({
            source: "desktop-managed",
            target: {
              httpBaseUrl: "http://127.0.0.1:3773/",
              wsBaseUrl: "ws://127.0.0.1:3773/",
            },
          });
          yield* remote.authorizeBearer({
            expectedEnvironmentId: DESCRIPTOR.environmentId,
            httpBaseUrl: "http://127.0.0.1:3773/",
            wsBaseUrl: "ws://127.0.0.1:3773/",
            bearerToken: "primary-bearer-token",
            connectionMethod: "direct",
          });

          yield* loadSecondaryConnectionRegistration({
            id: "wsl:ubuntu",
            label: "Ubuntu",
            httpBaseUrl: "http://127.0.0.1:3774/",
            wsBaseUrl: "ws://127.0.0.1:3774/",
            bootstrapToken: "secondary-bootstrap-token",
          }).pipe(Effect.provide(FetchHttpClient.layer));
          yield* remote.authorizeBearer({
            expectedEnvironmentId: DESCRIPTOR.environmentId,
            httpBaseUrl: "http://127.0.0.1:3774/",
            wsBaseUrl: "ws://127.0.0.1:3774/",
            bearerToken: "secondary-bearer-token",
            connectionMethod: "direct",
          });
        }).pipe(Effect.provide(makeRealAuthorizationLayer()));

        expect(descriptorFetches).toEqual([
          "http://127.0.0.1:3773/.well-known/t3/environment",
          "http://127.0.0.1:3774/.well-known/t3/environment",
        ]);
      }),
  );

  it.effect(
    "seeds verified HTTPS cache for https primary and never caches plain-HTTP LAN hosts",
    () =>
      Effect.gen(function* () {
        installBrowserGlobals("https://t3.example.test");
        const descriptorFetches: string[] = [];
        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: RequestInfo | URL) => {
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith("/.well-known/t3/environment")) {
              descriptorFetches.push(url);
              return Response.json(DESCRIPTOR);
            }
            return Response.json({
              ticket: "ws-ticket",
              expiresAt: "2099-01-01T00:00:00.000Z",
            });
          }),
        );

        const result = yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

          yield* loadPrimaryConnectionRegistration({
            source: "window-origin",
            target: {
              httpBaseUrl: "https://t3.example.test/",
              wsBaseUrl: "wss://t3.example.test/",
            },
          });
          const cachedHttps = yield* remote.lookupVerifiedHttpsDescriptor!({
            expectedEnvironmentId: DESCRIPTOR.environmentId,
            httpBaseUrl: "https://t3.example.test/",
          });

          yield* loadPrimaryConnectionRegistration({
            source: "configured",
            target: {
              httpBaseUrl: "http://192.168.1.50:3773/",
              wsBaseUrl: "ws://192.168.1.50:3773/",
            },
          });
          // Plain-HTTP LAN descriptor must not be cached, so authorizeBearer must re-verify it.
          yield* remote.authorizeBearer({
            expectedEnvironmentId: DESCRIPTOR.environmentId,
            httpBaseUrl: "http://192.168.1.50:3773/",
            wsBaseUrl: "ws://192.168.1.50:3773/",
            bearerToken: "lan-bearer-token",
            connectionMethod: "direct",
          });
          const cachedLan = yield* remote.lookupVerifiedHttpsDescriptor!({
            expectedEnvironmentId: DESCRIPTOR.environmentId,
            httpBaseUrl: "http://192.168.1.50:3773/",
          });

          return { cachedHttps, cachedLan };
        }).pipe(Effect.provide(makeRealAuthorizationLayer()));

        expect(result.cachedHttps).toEqual(Option.some(DESCRIPTOR));
        expect(result.cachedLan).toEqual(Option.none());
        expect(descriptorFetches).toEqual([
          "https://t3.example.test/.well-known/t3/environment",
          "http://192.168.1.50:3773/.well-known/t3/environment",
          "http://192.168.1.50:3773/.well-known/t3/environment",
        ]);
      }),
  );
});

describe("web wakeups and online path guard", () => {
  it("classifies short vs long hidden intervals, pageshow(persisted), resume, and focus sleep drift", () => {
    let inView = true;
    let wallMs = 100_000;
    let monotonicMs = 1_000;
    const tracker = createWebVisibilityWakeupTracker({
      isInView: () => inView,
      clock: {
        wallNowMs: () => wallMs,
        monotonicNowMs: () => monotonicMs,
      },
    });

    // Brief hide (< 10 s) emits application-active.
    inView = false;
    expect(tracker.onVisibilityChange()).toBeNull();
    wallMs += 4_000;
    monotonicMs += 4_000;
    inView = true;
    expect(tracker.onVisibilityChange()).toBe("application-active");

    // Ordinary tab hide (>= 10 s without OS sleep) stays application-active so healthy sockets are only probed.
    inView = false;
    expect(tracker.onVisibilityChange()).toBeNull();
    wallMs += 15_000;
    monotonicMs += 15_000;
    inView = true;
    expect(tracker.onVisibilityChange()).toBe("application-active");

    // OS sleep while hidden (wall clock jumps >= 10 s ahead of monotonic clock) promotes to application-active-long.
    inView = false;
    expect(tracker.onVisibilityChange()).toBeNull();
    wallMs += 20_000;
    monotonicMs += 50;
    inView = true;
    expect(tracker.onVisibilityChange()).toBe("application-active-long");

    // Staying in view (e.g. desktop main window hidden while a popped-out thread window keeps the page visible) emits nothing.
    wallMs += 30_000;
    monotonicMs += 30_000;
    expect(tracker.onVisibilityChange()).toBeNull();

    // Normal focus switch without sleep emits application-focused.
    wallMs += 30_000;
    monotonicMs += 30_000;
    expect(tracker.onFocus()).toBe("application-focused");

    // Wall-clock sleep drift (>= 10 s ahead of monotonic clock) on focus promotes to application-active-long.
    wallMs += 60_000;
    monotonicMs += 50;
    expect(tracker.onFocus()).toBe("application-active-long");
    // Immediately following focus does not double-fire.
    expect(tracker.onFocus()).toBe("application-focused");

    // System resume syncs clock offset so the following focus stays application-focused.
    wallMs += 20_000;
    expect(tracker.onSystemResume()).toBe("application-active-long");
    expect(tracker.onFocus()).toBe("application-focused");

    // pageshow(persisted) and document resume emit application-active-long; non-persisted pageshow is ignored.
    expect(tracker.onPageShow(false)).toBeNull();
    expect(tracker.onPageShow(true)).toBe("application-active-long");
    expect(tracker.onDocumentResume()).toBe("application-active-long");
  });

  it("emits network-changed on online only when connectivity was already online", () => {
    const tracker = createOnlinePathChangeTracker(true);
    expect(tracker.onOnline()).toBe("network-changed");

    tracker.onOffline();
    expect(tracker.onOnline()).toBeNull();
    expect(tracker.onOnline()).toBe("network-changed");

    const startedOffline = createOnlinePathChangeTracker(false);
    expect(startedOffline.onOnline()).toBeNull();
    expect(startedOffline.onOnline()).toBe("network-changed");
  });
});
