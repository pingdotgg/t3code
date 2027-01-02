import type {
  AuthBrowserSessionResult,
  AuthCreatePairingCredentialInput,
  AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentAuthInvalidError } from "@t3tools/contracts/environmentHttp";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { createBrowserHistory } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { installEnvironmentHttpTest } from "../test/environmentHttpTest";
import { __setPrimaryHttpRunnerForTests } from "./lib/runtime";

type TestWindow = {
  location: URL;
  history: {
    state: unknown;
    replaceState: (_data: unknown, _unused: string, url?: string) => void;
  };
  desktopBridge?: DesktopBridge;
};

const LOOPBACK_AUTH = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
} as const;

const DESKTOP_AUTH = {
  policy: "desktop-managed-local",
  bootstrapMethods: ["desktop-bootstrap"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
} as const;

const SESSION_EXPIRES_AT = DateTime.makeUnsafe("2026-04-05T00:00:00.000Z");
const unauthenticatedSession = (auth: AuthSessionState["auth"]): AuthSessionState => ({
  authenticated: false,
  auth,
});

const authenticatedSession = (auth: AuthSessionState["auth"]): AuthSessionState => ({
  authenticated: true,
  auth,
  sessionMethod: "browser-session-cookie",
  expiresAt: SESSION_EXPIRES_AT,
});

const browserSession = (scopes: AuthBrowserSessionResult["scopes"]): AuthBrowserSessionResult => ({
  authenticated: true,
  scopes,
  sessionMethod: "browser-session-cookie",
  expiresAt: SESSION_EXPIRES_AT,
});

function installTestBrowser(url: string) {
  const testWindow: TestWindow = {
    location: new URL(url),
    history: {
      state: null,
      replaceState: (data, _unused, nextUrl) => {
        testWindow.history.state = data;
        if (nextUrl !== undefined) {
          testWindow.location = new URL(nextUrl, testWindow.location.href);
        }
      },
    },
  };

  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("document", { title: "T3 Code" });

  return testWindow;
}

function sequence<A>(...values: ReadonlyArray<A>) {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)]!;
}

function createSignal() {
  let resolve = () => {};
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

let disposeHttpTest: (() => Promise<void>) | undefined;

async function installAuthApi(input: {
  readonly session?: () => AuthSessionState;
  readonly browserSession?: (
    credential: string,
  ) => Effect.Effect<AuthBrowserSessionResult, EnvironmentAuthInvalidError>;
  readonly pairingCredential?: (payload: AuthCreatePairingCredentialInput) => Effect.Effect<{
    readonly id: string;
    readonly credential: string;
    readonly label?: string;
    readonly expiresAt: DateTime.Utc;
  }>;
}) {
  const testApi = await installEnvironmentHttpTest({
    ...(input.session ? { session: () => Effect.succeed(input.session!()) } : {}),
    ...(input.browserSession
      ? { browserSession: (payload) => input.browserSession!(payload.credential) }
      : {}),
    ...(input.pairingCredential
      ? { pairingCredential: (payload) => input.pairingCredential!(payload) }
      : {}),
  });
  disposeHttpTest = testApi.dispose;
  return testApi;
}

describe("resolveInitialServerAuthGateState", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    installTestBrowser("http://localhost/");
  });

  afterEach(async () => {
    await disposeHttpTest?.();
    disposeHttpTest = undefined;
    const { __resetServerAuthBootstrapForTests } = await import("./environments/primary");
    __resetServerAuthBootstrapForTests();
    __setPrimaryHttpRunnerForTests();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reuses an in-flight silent bootstrap attempt", async () => {
    const nextSession = sequence(
      unauthenticatedSession(DESKTOP_AUTH),
      authenticatedSession(DESKTOP_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });

    const testWindow = installTestBrowser("http://localhost/");
    testWindow.desktopBridge = {
      getLocalEnvironmentBearerToken: async () => null,
      getLocalEnvironmentBootstraps: () => [
        {
          id: "primary",
          label: "Windows",
          httpBaseUrl: "http://localhost:3773",
          wsBaseUrl: "ws://localhost:3773",
          bootstrapToken: "desktop-bootstrap-token",
        },
      ],
    } as unknown as DesktopBridge;

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await Promise.all([resolveInitialServerAuthGateState(), resolveInitialServerAuthGateState()]);

    expect(testApi.calls.session).toBe(2);
    expect(testApi.calls.browserSession).toEqual([{ credential: "desktop-bootstrap-token" }]);
  });

  it("retries the desktop bootstrap while the backend is still unreachable", async () => {
    const nextSession = sequence(
      unauthenticatedSession(DESKTOP_AUTH),
      authenticatedSession(DESKTOP_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });
    // What FetchHttpClient yields when nothing listens on the backend port.
    const connectionRefused = new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request: HttpClientRequest.get("http://localhost:3773/api/auth/session"),
        cause: new TypeError("Failed to fetch"),
      }),
    });
    let unreachableAttempts = 1;
    __setPrimaryHttpRunnerForTests((effect) => {
      if (unreachableAttempts > 0) {
        unreachableAttempts -= 1;
        return Promise.reject(connectionRefused);
      }
      return testApi.run(effect);
    });

    const testWindow = installTestBrowser("http://localhost/");
    testWindow.desktopBridge = {
      getLocalEnvironmentBearerToken: async () => null,
      getLocalEnvironmentBootstraps: () => [
        {
          id: "primary",
          label: "Local",
          httpBaseUrl: "http://localhost:3773",
          wsBaseUrl: "ws://localhost:3773",
          bootstrapToken: "desktop-bootstrap-token",
        },
      ],
    } as unknown as DesktopBridge;

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    await Promise.all([
      expect(resolveInitialServerAuthGateState()).resolves.toEqual({ status: "authenticated" }),
      vi.advanceTimersByTimeAsync(1_000),
    ]);
    expect(testApi.calls.browserSession).toEqual([{ credential: "desktop-bootstrap-token" }]);
  });

  it("takes a pairing token from the location hash and strips it immediately", async () => {
    const testWindow = installTestBrowser("http://localhost/#token=pairing-token");
    const { takePairingTokenFromUrl } = await import("./environments/primary");

    expect(takePairingTokenFromUrl()).toBe("pairing-token");
    expect(testWindow.location.hash).toBe("");
    expect(testWindow.location.searchParams.get("token")).toBeNull();
  });

  it.each([
    { suffix: "#token=replacement-token", cached: false },
    { suffix: "#token=replacement-token", cached: true },
  ])(
    "re-pairs an authenticated browser with $suffix when cached=$cached",
    async ({ suffix, cached }) => {
      let scopes: AuthBrowserSessionResult["scopes"] = ["orchestration:read"];
      const testApi = await installAuthApi({
        session: () => ({ ...authenticatedSession(LOOPBACK_AUTH), scopes }),
        browserSession: () =>
          Effect.sync(() => {
            scopes = ["orchestration:read", "orchestration:operate"];
            return browserSession(scopes);
          }),
      });
      const testWindow = installTestBrowser("http://localhost/");
      const {
        resolveInitialServerAuthGateState,
        submitServerAuthCredential,
        takePairingTokenFromUrl,
      } = await import("./environments/primary");
      const { fetchSessionState } = await import("./environments/primary/auth");

      if (cached) {
        await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
          status: "authenticated",
        });
      }

      testWindow.location = new URL(`http://localhost/pair${suffix}`);
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
        status: "requires-auth",
        auth: LOOPBACK_AUTH,
      });
      expect(testApi.calls.browserSession).toEqual([]);

      const token = takePairingTokenFromUrl();
      expect(token).toBe("replacement-token");
      await submitServerAuthCredential(token!);

      expect(testApi.calls.browserSession).toEqual([{ credential: "replacement-token" }]);
      await expect(fetchSessionState()).resolves.toMatchObject({
        authenticated: true,
        scopes: ["orchestration:read", "orchestration:operate"],
      });
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
        status: "authenticated",
      });
    },
  );

  it("signs in with a pairing link before the app mounts when there is no session", async () => {
    let signedIn = false;
    const testApi = await installAuthApi({
      session: () =>
        signedIn ? authenticatedSession(LOOPBACK_AUTH) : unauthenticatedSession(LOOPBACK_AUTH),
      browserSession: () =>
        Effect.sync(() => {
          signedIn = true;
          return browserSession(["orchestration:read"]);
        }),
    });
    const testWindow = installTestBrowser("http://localhost/pair#token=link-token");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(
      Promise.all([resolveInitialServerAuthGateState(), resolveInitialServerAuthGateState()]),
    ).resolves.toEqual([{ status: "authenticated" }, { status: "authenticated" }]);
    expect(testApi.calls.session).toBe(2);
    expect(testApi.calls.browserSession).toEqual([{ credential: "link-token" }]);
    expect(testWindow.location.hash).toBe("");
  });

  it("keeps the session error instead of retrying a consumed pairing link", async () => {
    const verifying = createSignal();
    const testApi = await installAuthApi({
      session: () => {
        if (testApi.calls.browserSession.length > 0) verifying.resolve();
        return unauthenticatedSession(LOOPBACK_AUTH);
      },
      browserSession: () => Effect.succeed(browserSession(["orchestration:read"])),
    });
    const testWindow = installTestBrowser("http://localhost/pair#token=link-token");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const firstLoad = resolveInitialServerAuthGateState();
    await verifying.promise;
    expect(testWindow.location.hash).toBe("");
    const secondLoad = resolveInitialServerAuthGateState();
    await vi.runAllTimersAsync();
    const failure = {
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
      errorMessage: "Timed out waiting for authenticated session after bootstrap.",
    };
    await expect(firstLoad).resolves.toEqual(failure);
    await expect(secondLoad).resolves.toEqual(failure);
    expect(testApi.calls.browserSession).toEqual([{ credential: "link-token" }]);
  });

  it.each([false])("keeps rejected replacement pairing open when cached=%s", async (cached) => {
    const existingSession = {
      ...authenticatedSession(LOOPBACK_AUTH),
      scopes: ["orchestration:read"] as const,
    };
    const exchangeStarted = createSignal();
    const finishExchange = createSignal();
    const testApi = await installAuthApi({
      session: () => existingSession,
      browserSession: () =>
        Effect.gen(function* () {
          exchangeStarted.resolve();
          yield* Effect.promise(() => finishExchange.promise);
          return yield* new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            traceId: "trace-invalid-replacement",
          });
        }),
    });
    const testWindow = installTestBrowser("http://localhost/");
    const {
      resolveInitialServerAuthGateState,
      submitServerAuthCredential,
      takePairingTokenFromUrl,
    } = await import("./environments/primary");
    const { fetchSessionState } = await import("./environments/primary/auth");
    if (cached) {
      await resolveInitialServerAuthGateState();
    }
    testWindow.location = new URL("http://localhost/pair#token=invalid-replacement");
    const history = createBrowserHistory({
      window: {
        get location() {
          return testWindow.location;
        },
        history: testWindow.history,
        addEventListener() {},
        removeEventListener() {},
      },
    });
    const gateLoads: Array<ReturnType<typeof resolveInitialServerAuthGateState>> = [];
    const unsubscribe = history.subscribe(() => {
      gateLoads.push(resolveInitialServerAuthGateState());
    });
    try {
      const requiresAuth = { status: "requires-auth", auth: LOOPBACK_AUTH };
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual(requiresAuth);

      // Token removal synchronously reloads the TanStack auth gate via replaceState.
      const pairingHistoryState = history.location.state;
      const token = takePairingTokenFromUrl();
      expect(history.location.state).toEqual(pairingHistoryState);
      expect(gateLoads).toHaveLength(1);
      await expect(gateLoads[0]).resolves.toEqual(requiresAuth);
      const rejected = expect(submitServerAuthCredential(token!)).rejects.toMatchObject({
        _tag: "PrimaryEnvironmentPairingCredentialRejectedError",
        message: "Invalid pairing token. Check the token and try again.",
      });
      await exchangeStarted.promise;
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual(requiresAuth);
      finishExchange.resolve();
      await rejected;
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual(requiresAuth);
      expect(testApi.calls.browserSession).toEqual([{ credential: "invalid-replacement" }]);
      await expect(fetchSessionState()).resolves.toEqual(existingSession);

      testWindow.history.replaceState({}, "", "/");
      await expect(gateLoads[1]).resolves.toEqual({ status: "authenticated" });
      testWindow.history.replaceState({}, "", "/pair");
      await expect(gateLoads[2]).resolves.toEqual({ status: "authenticated" });
    } finally {
      finishExchange.resolve();
      unsubscribe();
      history.destroy();
    }
  });

  it("reports a rejected URL token without caching false success", async () => {
    const cause = new EnvironmentAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-invalid-url-credential",
    });
    const nextSession = sequence(
      authenticatedSession(LOOPBACK_AUTH),
      unauthenticatedSession(LOOPBACK_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.fail(cause),
    });
    installTestBrowser("http://localhost/#token=rejected-token");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
      errorMessage: "Invalid pairing token. Check the token and try again.",
    });
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
    });
    expect(testApi.calls.browserSession).toEqual([{ credential: "rejected-token" }]);
  });

  it("opens the desktop app early and connects only once the server accepts", async () => {
    let session = authenticatedSession(DESKTOP_AUTH);
    const testApi = await installAuthApi({ session: () => session });
    const auth = await import("./environments/primary/auth");
    const stored = new Map<string, string>();
    const startEarly = async () => {
      auth.__resetServerAuthBootstrapForTests();
      const answer = createSignal();
      const reloaded = createSignal();
      __setPrimaryHttpRunnerForTests(async (effect) => {
        await answer.promise;
        return testApi.run(effect);
      });
      const testWindow = installTestBrowser("http://localhost/");
      Object.assign(testWindow.location, { reload: reloaded.resolve });
      Object.assign(testWindow, {
        sessionStorage: {
          getItem: (key: string) => stored.get(key) ?? null,
          setItem: (key: string, value: string) => stored.set(key, value),
        },
      });
      testWindow.desktopBridge = {
        getHostEnvironmentId: async () => "local",
        getLocalEnvironmentBearerToken: async () => "token",
        getLocalEnvironmentBootstraps: () => [],
      } as unknown as DesktopBridge;
      const gate = () => auth.resolveServerAuthGateState(async () => true);
      const run = { released: false, reloaded: reloaded.promise, answer: answer.resolve, gate };
      void auth.earlyStart.accepted.promise.then(() => {
        run.released = true;
      });
      expect(await gate()).toEqual({ status: "authenticated" });
      expect(run.released).toBe(false);
      return run;
    };

    const accepted = await startEarly();
    accepted.answer();
    await auth.earlyStart.accepted.promise;
    expect(await accepted.gate()).toEqual({ status: "authenticated" });

    session = unauthenticatedSession(DESKTOP_AUTH);
    const refused = await startEarly();
    refused.answer();
    await refused.reloaded;
    expect(refused.released).toBe(false);
    // The reloaded page waits for the server again.
    expect(auth.mayStartEarly()).toBe(false);
  });
});
