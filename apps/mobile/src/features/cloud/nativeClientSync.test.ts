// @effect-diagnostics nodeBuiltinImport:off - loads the installed @clerk/expo nativeClientSync module directly.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const CLERK_CLIENT_JWT_KEY = "__clerk_client_jwt";
const mobilePackageJson = NodePath.resolve(__dirname, "../../../package.json");
const requireFromMobile = NodeModule.createRequire(mobilePackageJson);
const expoPackageDir = NodePath.dirname(requireFromMobile.resolve("@clerk/expo/package.json"));
const nativeClientSyncPath = NodePath.join(expoPackageDir, "dist/provider/nativeClientSync.js");
const runtimePath = NodePath.join(expoPackageDir, "dist/utils/runtime.js");

function makeClientToken(clientId: string, version: number): string {
  const payload = Buffer.from(
    JSON.stringify({ id: clientId, rotating_token: String(version) }),
  ).toString("base64url");
  return `header.${payload}.signature`;
}

interface FakeSession {
  readonly id: string;
  readonly status: "active" | "pending";
  readonly user: { readonly id: string; readonly updatedAt: number };
}

interface FakeClientPayload {
  readonly id: string;
  readonly sessions: readonly FakeSession[];
  readonly responseToken?: string | null;
}

interface FakeClient {
  id: string;
  lastActiveSessionId: string | null;
  signedInSessions: readonly FakeSession[];
  fromJSON: (payload: Pick<FakeClientPayload, "id" | "sessions">) => FakeClient;
  fetch: (options?: {
    readonly fetchMaxTries?: number;
    readonly abortSignal?: AbortSignal;
  }) => Promise<FakeClient>;
}

interface FapiClientStub {
  request: (
    requestInit: { readonly path?: string; readonly signal?: AbortSignal },
    options?: unknown,
  ) => Promise<unknown>;
}

interface SyncableClerkStub {
  client: FakeClient | null;
  session: FakeSession | null;
  __internal_setActiveInProgress: boolean;
  __internal_reconcileNativeAuth?: () => Promise<"signed-in" | "signed-out" | "sync-failed">;
  getFapiClient?: () => FapiClientStub;
  addListener: (listener: () => void) => () => void;
  setActive: (params: { readonly session: FakeSession | null }) => Promise<void>;
  updateClient: (
    client: FakeClient,
    options?: { readonly __internal_dangerouslySkipEmit?: boolean },
  ) => void;
  handleUnauthenticated: (options?: { readonly broadcast?: boolean }) => Promise<unknown>;
  __internal_reloadInitialResources: () => Promise<void>;
}

interface NativeModuleStub {
  configureNative: (
    publishableKey: string,
    seedDeviceToken: string | null,
    proxyUrl: string | null,
  ) => Promise<void>;
  setUpdateRequiredViewEnabled?: (enabled: boolean) => Promise<void>;
  getDeviceToken: () => Promise<string | null>;
  setDeviceToken: (token: string | null, expected: string | null) => Promise<boolean>;
  refreshClient: () => Promise<void>;
  getAuthFlowState: () => Promise<{
    readonly isLoaded: boolean;
    readonly isAuthFlowComplete: boolean;
  }>;
  addListener: (
    event: string,
    listener: (payload?: unknown) => void,
  ) => { readonly remove: () => void };
}

interface LoadedNativeClientSync {
  readonly createNativeClientSync: (
    native: NativeModuleStub,
    publishableKey: string,
    proxyUrl: string | null,
    getUserTokenCache: () => {
      readonly getToken: (key: string) => Promise<string | null>;
      readonly saveToken: (key: string, token: string) => Promise<void>;
      readonly clearToken?: (key: string) => Promise<void>;
    },
    getNativeUpdateRequiredViewEnabled?: () => boolean,
  ) => {
    readonly tokenCache: {
      readonly getClientToken: () => Promise<{
        readonly token: string | null;
        readonly fromNative: boolean;
      }>;
      readonly getToken: (key: string) => Promise<string | null>;
      readonly saveToken: (key: string, token: string) => Promise<void>;
      readonly saveClientToken: (
        token: string,
        requestToken: string | null,
        fromNative?: boolean,
      ) => Promise<void>;
    };
    readonly attach: (clerk: SyncableClerkStub) => () => void;
  };
  readonly idle: () => Promise<void>;
  readonly appState: {
    currentState: string;
    moveTo: (state: string) => void;
  };
}

function loadFreshNativeClientSync(): LoadedNativeClientSync {
  const appStateListeners = new Set<(state: string) => void>();
  const appState = {
    currentState: "active",
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appStateListeners.add(listener);
      return { remove: () => appStateListeners.delete(listener) };
    },
    moveTo(state: string) {
      this.currentState = state;
      for (const listener of Array.from(appStateListeners)) listener(state);
    },
  };
  const reactNativeMock = {
    AppState: appState,
    Platform: { OS: "ios", constants: { reactNativeVersion: { major: 0, minor: 88, patch: 1 } } },
  };

  const evaluateCjs = (filePath: string, customRequire: (id: string) => unknown): unknown => {
    const source = NodeFS.readFileSync(filePath, "utf8");
    const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
    const fn = new Function(
      "exports",
      "require",
      "module",
      "__filename",
      "__dirname",
      "__DEV__",
      source,
    );
    fn(moduleObj.exports, customRequire, moduleObj, filePath, NodePath.dirname(filePath), false);
    return moduleObj.exports;
  };

  const runtimeRequire = NodeModule.createRequire(runtimePath);
  const runtimeExports = evaluateCjs(runtimePath, (id) =>
    id === "react-native" ? reactNativeMock : runtimeRequire(id),
  );

  const syncRequire = NodeModule.createRequire(nativeClientSyncPath);
  const syncExports = evaluateCjs(nativeClientSyncPath, (id) => {
    if (id === "react-native") return reactNativeMock;
    if (id === "../utils/runtime") return runtimeExports;
    return syncRequire(id);
  }) as {
    readonly createNativeClientSync: LoadedNativeClientSync["createNativeClientSync"];
    readonly idle: LoadedNativeClientSync["idle"];
  };

  return {
    createNativeClientSync: syncExports.createNativeClientSync,
    idle: syncExports.idle,
    appState,
  };
}

function makeMemoryCache(initial?: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    store,
    getToken: vi.fn(async (key: string) => store.get(key) ?? null),
    saveToken: vi.fn(async (key: string, token: string) => {
      store.set(key, token);
    }),
    clearToken: vi.fn(async (key: string) => {
      store.delete(key);
    }),
  };
}

function makeHarness(options: {
  readonly nativeToken: string | null;
  readonly nativeSignedIn: boolean;
  readonly nativeLoaded?: boolean;
  readonly fallbackTokens?: Record<string, string>;
  readonly initialClient?: {
    readonly id: string;
    readonly sessions: readonly FakeSession[];
  } | null;
  readonly fetchClient: (
    token: string | null,
    fetchOptions?: { readonly abortSignal?: AbortSignal },
  ) => Promise<FakeClientPayload>;
  readonly onNativeRefresh?: () => Promise<void>;
  readonly onConfigureNative?: () => Promise<void>;
  readonly onSetDeviceToken?: (token: string | null, expected: string | null) => Promise<boolean>;
  readonly delayConfigureNative?: Promise<void>;
}) {
  const { createNativeClientSync, idle, appState } = loadFreshNativeClientSync();
  const fallbackCache = makeMemoryCache(options.fallbackTokens);
  const nativeListeners = new Map<string, Set<(payload?: unknown) => void>>();

  let nativeDeviceToken = options.nativeToken;
  let nativeAuthFlowComplete = options.nativeSignedIn;
  let nativeAuthFlowLoaded = options.nativeLoaded ?? true;
  let nativeConfigured = false;
  let nativeRefreshCalls = 0;
  let jsFetchCalls = 0;

  const native: NativeModuleStub = {
    configureNative: vi.fn(async (_pk, seed) => {
      if (options.delayConfigureNative) await options.delayConfigureNative;
      await options.onConfigureNative?.();
      nativeConfigured = true;
      if (nativeDeviceToken === null && seed) nativeDeviceToken = seed;
    }),
    setUpdateRequiredViewEnabled: vi.fn(async () => undefined),
    getDeviceToken: vi.fn(async () => (nativeConfigured ? nativeDeviceToken : null)),
    setDeviceToken: vi.fn(async (token, expected) => {
      if (!nativeConfigured) throw new Error("not configured");
      if (options.onSetDeviceToken) return options.onSetDeviceToken(token, expected);
      if (nativeDeviceToken !== expected) return false;
      nativeDeviceToken = token;
      return true;
    }),
    refreshClient: vi.fn(async () => {
      nativeRefreshCalls += 1;
      await options.onNativeRefresh?.();
    }),
    getAuthFlowState: vi.fn(async () => ({
      isLoaded: nativeConfigured && nativeAuthFlowLoaded,
      isAuthFlowComplete: nativeConfigured && nativeAuthFlowLoaded && nativeAuthFlowComplete,
    })),
    addListener: (event, listener) => {
      let listeners = nativeListeners.get(event);
      if (!listeners) {
        listeners = new Set();
        nativeListeners.set(event, listeners);
      }
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
  };

  const sync = createNativeClientSync(
    native,
    "pk_test_example",
    null,
    () => fallbackCache,
    () => true,
  );

  const clerkListeners = new Set<() => void>();
  const sessionEmissions: Array<string | null> = [];

  const emitClerk = () => {
    sessionEmissions.push(clerk.session?.id ?? null);
    for (const listener of Array.from(clerkListeners)) listener();
  };

  // Mirrors @clerk/clerk-js's singleton Client (Client.getOrCreateInstance()), which mutates
  // itself in place via fromJSON after fapiClient's onAfterResponse hooks resolve.
  const singletonClient: FakeClient = {
    id: options.initialClient?.id ?? "",
    lastActiveSessionId: options.initialClient?.sessions[0]?.id ?? null,
    signedInSessions: options.initialClient?.sessions ?? [],
    fromJSON(payload) {
      this.id = payload.id;
      this.lastActiveSessionId = payload.sessions[0]?.id ?? null;
      this.signedInSessions = payload.sessions;
      return this;
    },
    async fetch(fetchOptions) {
      jsFetchCalls += 1;
      const { token: requestToken, fromNative } = await sync.tokenCache.getClientToken();
      const response = await options.fetchClient(requestToken, fetchOptions);
      if (response.responseToken) {
        await sync.tokenCache.saveClientToken(response.responseToken, requestToken, fromNative);
      }
      return this.fromJSON(response);
    },
  };

  const clerk: SyncableClerkStub = {
    client: options.initialClient ? singletonClient : null,
    session: options.initialClient?.sessions[0] ?? null,
    __internal_setActiveInProgress: false,
    addListener: (listener) => {
      clerkListeners.add(listener);
      return () => clerkListeners.delete(listener);
    },
    setActive: vi.fn(async ({ session }) => {
      clerk.__internal_setActiveInProgress = true;
      try {
        clerk.session = session;
        emitClerk();
      } finally {
        clerk.__internal_setActiveInProgress = false;
      }
    }),
    updateClient: (nextClient, updateOptions) => {
      if (!clerk.client) {
        clerk.session = nextClient.signedInSessions[0] ?? null;
      }
      clerk.client = nextClient;
      if (clerk.session) {
        clerk.session =
          nextClient.signedInSessions.find((session) => session.id === clerk.session?.id) ?? null;
      }
      if (!updateOptions?.__internal_dangerouslySkipEmit) emitClerk();
    },
    handleUnauthenticated: vi.fn(async () => {
      clerk.session = null;
      emitClerk();
    }),
    __internal_reloadInitialResources: vi.fn(async () => {
      const fetched = await singletonClient.fetch();
      clerk.updateClient(fetched);
    }),
  };

  // Simulates any Clerk FAPI request: onAfterResponse runs saveClientToken before
  // BaseResource/_baseFetch applies the client payload to the singleton Client in place.
  const applyFapiClientResponse = async (
    response: FakeClientPayload,
    requestToken: string | null,
    fromNative?: boolean,
  ) => {
    if (response.responseToken) {
      await sync.tokenCache.saveClientToken(response.responseToken, requestToken, fromNative);
    }
    singletonClient.fromJSON(response);
    clerk.updateClient(singletonClient);
  };

  return {
    sync,
    idle,
    native,
    clerk,
    singletonClient,
    fallbackCache,
    appState,
    sessionEmissions,
    applyFapiClientResponse,
    emitNative: (event: string, payload?: unknown) => {
      for (const listener of Array.from(nativeListeners.get(event) ?? [])) listener(payload);
    },
    setNativeState: (next: {
      readonly token?: string | null;
      readonly signedIn?: boolean;
      readonly loaded?: boolean;
    }) => {
      if ("token" in next) nativeDeviceToken = next.token ?? null;
      if ("signedIn" in next && next.signedIn !== undefined) nativeAuthFlowComplete = next.signedIn;
      if ("loaded" in next && next.loaded !== undefined) nativeAuthFlowLoaded = next.loaded;
    },
    counts: () => ({ jsFetchCalls, nativeRefreshCalls }),
  };
}

const signedInSession: FakeSession = {
  id: "sess_1",
  status: "active",
  user: { id: "user_1", updatedAt: 100 },
};

afterEach(() => {
  vi.useRealTimers();
});

describe("nativeClientSync desync prevention and recovery", () => {
  it("rejects an orphaned client before Clerk mutates the singleton client in place and re-pulls native's client", async () => {
    const t1 = makeClientToken("client_a", 1);
    const t2 = makeClientToken("client_a", 2);
    const tAnon = makeClientToken("client_b", 1);

    const h = makeHarness({
      nativeToken: t2,
      nativeSignedIn: true,
      initialClient: { id: "client_a", sessions: [signedInSession] },
      fetchClient: async (token) =>
        token === t2
          ? { id: "client_a", sessions: [signedInSession], responseToken: t2 }
          : { id: "client_b", sessions: [], responseToken: tAnon },
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };
    expect(await h.sync.tokenCache.getToken(CLERK_CLIENT_JWT_KEY)).toBe(t2);

    // A JS request sent with retired t1 comes back with anonymous client_b.
    // saveClientToken must reject before singletonClient.fromJSON mutates client_a in place.
    await expect(
      h.applyFapiClientResponse({ id: "client_b", sessions: [], responseToken: tAnon }, t1),
    ).rejects.toThrow("Rejected stale Clerk client response.");

    expect(h.singletonClient.id).toBe("client_a");
    expect(h.singletonClient.signedInSessions).toEqual([signedInSession]);
    expect(h.clerk.client?.id).toBe("client_a");
    expect(h.clerk.session?.id).toBe("sess_1");

    await vi.waitFor(() => {
      expect(h.counts().jsFetchCalls).toBe(1);
    });
    expect(h.clerk.client?.id).toBe("client_a");
    expect(h.clerk.session?.id).toBe("sess_1");
    expect(h.sessionEmissions).not.toContain(null);
  });

  it("heals JS on attach when an initial load hit a retired token before attach ran", async () => {
    const t1 = makeClientToken("client_a", 1);
    const t2 = makeClientToken("client_a", 2);
    const tAnon = makeClientToken("client_b", 1);

    const h = makeHarness({
      nativeToken: t2,
      nativeSignedIn: true,
      initialClient: null,
      fetchClient: async (token) =>
        token === t2
          ? { id: "client_a", sessions: [signedInSession], responseToken: t2 }
          : { id: "client_b", sessions: [], responseToken: tAnon },
    });

    // Simulate clerk.load() rejecting on orphaned client_b before ClerkProvider's useEffect calls attach().
    expect(await h.sync.tokenCache.getToken(CLERK_CLIENT_JWT_KEY)).toBe(t2);
    await expect(
      h.applyFapiClientResponse({ id: "client_b", sessions: [], responseToken: tAnon }, t1),
    ).rejects.toThrow("Rejected stale Clerk client response.");
    expect(h.clerk.client).toBeNull();
    expect(h.clerk.session).toBeNull();

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };

    await vi.waitFor(() => {
      expect(h.clerk.client?.id).toBe("client_a");
      expect(h.clerk.session?.id).toBe("sess_1");
    });
  });

  it("keeps recovery fetches bounded when stored token keeps producing orphaned clients and native rejects writes", async () => {
    vi.useFakeTimers();
    const tExpired = makeClientToken("client_a", 1);
    const tAnon = makeClientToken("client_b", 1);

    const h = makeHarness({
      nativeToken: tExpired,
      nativeSignedIn: true,
      initialClient: { id: "client_a", sessions: [signedInSession] },
      onSetDeviceToken: async () => false,
      fetchClient: async () => ({
        id: "client_b",
        sessions: [],
        responseToken: tAnon,
      }),
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };
    expect(await h.sync.tokenCache.getToken(CLERK_CLIENT_JWT_KEY)).toBe(tExpired);
    await vi.advanceTimersByTimeAsync(0);

    h.emitNative("clerkNativeClientInvalidated");
    await vi.advanceTimersByTimeAsync(60_000);

    // One invalidation runs one bounded retry batch (1 initial + 2 retries = 3), never requeuing itself.
    expect(h.counts().jsFetchCalls).toBe(3);
    expect(h.clerk.client?.id).toBe("client_a");
    expect(h.clerk.session?.id).toBe("sess_1");
  });

  it("recovers JS and heals the fallback token cache when configureNative finishes after the 3s startup timeout", async () => {
    vi.useFakeTimers();
    const tSignedIn = makeClientToken("client_a", 1);
    const tAnon = makeClientToken("client_b", 1);

    let releaseConfigure!: () => void;
    const delayConfigureNative = new Promise<void>((resolve) => {
      releaseConfigure = resolve;
    });

    const h = makeHarness({
      nativeToken: tSignedIn,
      nativeSignedIn: true,
      fallbackTokens: {},
      initialClient: null,
      delayConfigureNative,
      fetchClient: async (token) =>
        token === tSignedIn
          ? { id: "client_a", sessions: [signedInSession], responseToken: tSignedIn }
          : { id: "client_b", sessions: [], responseToken: tAnon },
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };

    const loadPromise = h.clerk.__internal_reloadInitialResources();
    await vi.advanceTimersByTimeAsync(3_000);
    await loadPromise;

    expect(h.clerk.client?.id).toBe("client_b");
    expect(h.clerk.session).toBeNull();
    expect(h.fallbackCache.store.get(CLERK_CLIENT_JWT_KEY)).toBe(tAnon);

    releaseConfigure();
    await vi.waitFor(() => {
      expect(h.clerk.client?.id).toBe("client_a");
      expect(h.clerk.session?.id).toBe("sess_1");
    });
    expect(h.fallbackCache.store.get(CLERK_CLIENT_JWT_KEY)).toBe(tSignedIn);
  });

  it("keeps native sync ready when post-timeout fallback cache read or handoff rejects", async () => {
    vi.useFakeTimers();
    const tSignedIn = makeClientToken("client_a", 1);
    const tAnon = makeClientToken("client_b", 1);

    let releaseConfigure!: () => void;
    const delayConfigureNative = new Promise<void>((resolve) => {
      releaseConfigure = resolve;
    });

    const h = makeHarness({
      nativeToken: tSignedIn,
      nativeSignedIn: true,
      fallbackTokens: {},
      initialClient: null,
      delayConfigureNative,
      fetchClient: async (token) =>
        token === tSignedIn
          ? { id: "client_a", sessions: [signedInSession], responseToken: tSignedIn }
          : { id: "client_b", sessions: [], responseToken: tAnon },
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };

    const loadPromise = h.clerk.__internal_reloadInitialResources();
    await vi.advanceTimersByTimeAsync(3_000);
    await loadPromise;

    // Simulate fallback SecureStore read rejecting when configureOnce wakes up post-timeout.
    h.fallbackCache.getToken.mockRejectedValueOnce(new Error("Keychain read failed"));

    releaseConfigure();
    await vi.waitFor(() => {
      expect(h.clerk.client?.id).toBe("client_a");
      expect(h.clerk.session?.id).toBe("sess_1");
    });
    expect(await h.sync.tokenCache.getToken(CLERK_CLIENT_JWT_KEY)).toBe(tSignedIn);
    expect(h.fallbackCache.store.get(CLERK_CLIENT_JWT_KEY)).toBe(tSignedIn);
  });

  it("retries failed JS client refetches after a native sign-in and repairs on foreground return", async () => {
    vi.useFakeTimers();
    const tSignedIn = makeClientToken("client_a", 1);
    let remainingFailures = 3;

    const h = makeHarness({
      nativeToken: tSignedIn,
      nativeSignedIn: false,
      initialClient: { id: "client_a", sessions: [] },
      fetchClient: async () => {
        if (remainingFailures > 0) {
          remainingFailures -= 1;
          throw new TypeError("Network request failed");
        }
        return { id: "client_a", sessions: [signedInSession], responseToken: tSignedIn };
      },
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };
    expect(await h.sync.tokenCache.getToken(CLERK_CLIENT_JWT_KEY)).toBe(tSignedIn);
    await vi.advanceTimersByTimeAsync(0);

    h.setNativeState({ signedIn: true });
    h.emitNative("clerkNativeClientInvalidated");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.clerk.session).toBeNull();
    expect(h.counts().jsFetchCalls).toBe(3);

    h.appState.moveTo("background");
    h.appState.moveTo("active");
    await vi.waitFor(() => {
      expect(h.clerk.session?.id).toBe("sess_1");
    });
  });

  it("reconciles a same-clientId desync where native is signed in and JS is signed out", async () => {
    const tSignedIn = makeClientToken("client_a", 1);

    const h = makeHarness({
      nativeToken: tSignedIn,
      nativeSignedIn: true,
      initialClient: { id: "client_a", sessions: [] },
      fetchClient: async () => ({
        id: "client_a",
        sessions: [signedInSession],
        responseToken: tSignedIn,
      }),
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };

    await vi.waitFor(() => {
      expect(h.clerk.session?.id).toBe("sess_1");
    });
  });

  it("refreshes native when native reports signed-in on a same-clientId desync that the server confirms is signed out", async () => {
    const tClient = makeClientToken("client_a", 1);

    const h = makeHarness({
      nativeToken: tClient,
      nativeSignedIn: true,
      initialClient: { id: "client_a", sessions: [] },
      fetchClient: async () => ({
        id: "client_a",
        sessions: [],
        responseToken: tClient,
      }),
      onNativeRefresh: async () => {
        h.setNativeState({ signedIn: false });
      },
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };

    await vi.waitFor(() => {
      expect(h.counts().nativeRefreshCalls).toBe(1);
    });
    expect(h.clerk.session).toBeNull();
  });

  it("makes zero extra network calls on foreground when JS and native already agree", async () => {
    const tClient = makeClientToken("client_a", 1);

    const h = makeHarness({
      nativeToken: tClient,
      nativeSignedIn: false,
      initialClient: { id: "client_a", sessions: [] },
      fetchClient: async () => ({
        id: "client_a",
        sessions: [],
        responseToken: tClient,
      }),
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };
    await h.sync.tokenCache.getToken(CLERK_CLIENT_JWT_KEY);

    h.appState.moveTo("background");
    h.appState.moveTo("active");
    await h.idle();

    expect(h.counts()).toEqual({ jsFetchCalls: 0, nativeRefreshCalls: 0 });
  });

  it("reports sync-failed from route recovery when native is signed in and refetch fails, then recovers on retry", async () => {
    vi.useFakeTimers();
    const tSignedIn = makeClientToken("client_a", 1);
    let online = false;

    const h = makeHarness({
      nativeToken: tSignedIn,
      nativeSignedIn: true,
      initialClient: { id: "client_a", sessions: [] },
      fetchClient: async () => {
        if (!online) throw new TypeError("Network request failed");
        return { id: "client_a", sessions: [signedInSession], responseToken: tSignedIn };
      },
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };
    const firstAttempt = h.clerk.__internal_reconcileNativeAuth?.();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await firstAttempt).toBe("sync-failed");
    expect(h.clerk.session).toBeNull();

    online = true;
    expect(await h.clerk.__internal_reconcileNativeAuth?.()).toBe("signed-in");
    expect(h.clerk.session?.id).toBe("sess_1");
  });

  it("reports sync-failed when server confirms signed out but native fails to clear its session", async () => {
    const tClient = makeClientToken("client_a", 1);
    let allowNativeRefresh = false;

    const h = makeHarness({
      nativeToken: tClient,
      nativeSignedIn: true,
      initialClient: { id: "client_a", sessions: [] },
      fetchClient: async () => ({
        id: "client_a",
        sessions: [],
        responseToken: tClient,
      }),
      onNativeRefresh: async () => {
        if (!allowNativeRefresh) throw new Error("native refresh failed");
        h.setNativeState({ signedIn: false });
      },
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };
    expect(await h.clerk.__internal_reconcileNativeAuth?.()).toBe("sync-failed");

    allowNativeRefresh = true;
    expect(await h.clerk.__internal_reconcileNativeAuth?.()).toBe("signed-out");
  });

  it("reports signed-out with zero network calls when JS and native already agree signed out", async () => {
    const tClient = makeClientToken("client_a", 1);

    const h = makeHarness({
      nativeToken: tClient,
      nativeSignedIn: false,
      initialClient: { id: "client_a", sessions: [] },
      fetchClient: async () => ({
        id: "client_a",
        sessions: [],
        responseToken: tClient,
      }),
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };
    expect(await h.clerk.__internal_reconcileNativeAuth?.()).toBe("signed-out");
    expect(h.counts()).toEqual({ jsFetchCalls: 0, nativeRefreshCalls: 0 });
  });

  it("rejects a late equal-token response from the fallback client after JS recovered native's active client", async () => {
    vi.useFakeTimers();
    const tSignedIn = makeClientToken("client_a", 1);
    const tAnon = makeClientToken("client_b", 1);

    let releaseConfigure!: () => void;
    const delayConfigureNative = new Promise<void>((resolve) => {
      releaseConfigure = resolve;
    });

    const h = makeHarness({
      nativeToken: tSignedIn,
      nativeSignedIn: true,
      fallbackTokens: {},
      initialClient: null,
      delayConfigureNative,
      fetchClient: async (token) =>
        token === tSignedIn
          ? { id: "client_a", sessions: [signedInSession], responseToken: tSignedIn }
          : { id: "client_b", sessions: [], responseToken: tAnon },
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };

    const loadPromise = h.clerk.__internal_reloadInitialResources();
    await vi.advanceTimersByTimeAsync(3_000);
    await loadPromise;
    expect(h.clerk.client?.id).toBe("client_b");

    // Native configuration completes and recovers client_a + sess_1 in JS.
    releaseConfigure();
    await vi.waitFor(() => {
      expect(h.clerk.client?.id).toBe("client_a");
      expect(h.clerk.session?.id).toBe("sess_1");
    });

    // A late in-flight fallback request carrying requestToken === tAnon echoes responseToken === tAnon.
    await expect(
      h.applyFapiClientResponse({ id: "client_b", sessions: [], responseToken: tAnon }, tAnon),
    ).rejects.toThrow("Rejected stale Clerk client response.");

    expect(h.singletonClient.id).toBe("client_a");
    expect(h.clerk.session?.id).toBe("sess_1");
    expect(h.fallbackCache.store.get(CLERK_CLIENT_JWT_KEY)).toBe(tSignedIn);
  });

  it("waits for native auth to finish loading before allowing AuthView and fails closed on timeout", async () => {
    vi.useFakeTimers();
    const tSignedIn = makeClientToken("client_a", 1);

    const h = makeHarness({
      nativeToken: tSignedIn,
      nativeSignedIn: true,
      nativeLoaded: false,
      initialClient: { id: "client_a", sessions: [] },
      fetchClient: async () => ({
        id: "client_a",
        sessions: [signedInSession],
        responseToken: tSignedIn,
      }),
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };

    // When native stays unloaded past the deadline, route recovery fails closed instead of returning signed-out.
    const timedOutAttempt = h.clerk.__internal_reconcileNativeAuth?.();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await timedOutAttempt).toBe("sync-failed");
    expect(h.clerk.session).toBeNull();

    // When native finishes restoring its session while route recovery is waiting, JS pulls and signs in.
    const restoredAttempt = h.clerk.__internal_reconcileNativeAuth?.();
    await vi.advanceTimersByTimeAsync(500);
    h.setNativeState({ loaded: true, signedIn: true });
    h.emitNative("clerkNativeAuthFlowChanged", { isLoaded: true, isAuthFlowComplete: true });

    expect(await restoredAttempt).toBe("signed-in");
    expect(h.clerk.session?.id).toBe("sess_1");
  });

  it("aborts a stalled refetch so retry recovers, and returns sync-failed when route recovery hits its deadline", async () => {
    vi.useFakeTimers();
    const tSignedIn = makeClientToken("client_a", 1);
    const abortedSignals: boolean[] = [];
    let stallAll = false;
    let attempt = 0;

    const h = makeHarness({
      nativeToken: tSignedIn,
      nativeSignedIn: true,
      initialClient: { id: "client_a", sessions: [] },
      fetchClient: async (_token, fetchOptions) => {
        attempt += 1;
        if (stallAll || attempt === 1) {
          return await new Promise<FakeClientPayload>((_resolve, reject) => {
            fetchOptions?.abortSignal?.addEventListener("abort", () => {
              abortedSignals.push(true);
              reject(new Error("Aborted"));
            });
          });
        }
        return { id: "client_a", sessions: [signedInSession], responseToken: tSignedIn };
      },
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };

    // Attempt 1 stalls, is aborted at 4s, and retry recovers on attempt 2 inside the 8s route deadline.
    const recoveredAttempt = h.clerk.__internal_reconcileNativeAuth?.();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await recoveredAttempt).toBe("signed-in");
    expect(abortedSignals).toEqual([true]);
    expect(h.clerk.session?.id).toBe("sess_1");

    // Reset JS to signed out and stall every fetch to verify route recovery bounds itself at 8s.
    h.clerk.session = null;
    h.singletonClient.fromJSON({ id: "client_a", sessions: [] });
    stallAll = true;
    const boundedAttempt = h.clerk.__internal_reconcileNativeAuth?.();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await boundedAttempt).toBe("sync-failed");
    await vi.advanceTimersByTimeAsync(20_000);
  });

  it("rejects a late fallback response that rotates its anonymous token instead of reclaiming over native's client", async () => {
    vi.useFakeTimers();
    const tSignedIn = makeClientToken("client_a", 1);
    const tAnon1 = makeClientToken("client_b", 1);
    const tAnon2 = makeClientToken("client_b", 2);

    let releaseConfigure!: () => void;
    const delayConfigureNative = new Promise<void>((resolve) => {
      releaseConfigure = resolve;
    });

    const h = makeHarness({
      nativeToken: tSignedIn,
      nativeSignedIn: true,
      fallbackTokens: {},
      initialClient: null,
      delayConfigureNative,
      fetchClient: async (token) =>
        token === tSignedIn
          ? { id: "client_a", sessions: [signedInSession], responseToken: tSignedIn }
          : { id: "client_b", sessions: [], responseToken: tAnon1 },
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };

    const loadPromise = h.clerk.__internal_reloadInitialResources();
    await vi.advanceTimersByTimeAsync(3_000);
    await loadPromise;
    expect(h.clerk.client?.id).toBe("client_b");

    // Native finishes configuring with client_a and JS recovers sess_1.
    releaseConfigure();
    await vi.waitFor(() => {
      expect(h.clerk.client?.id).toBe("client_a");
      expect(h.clerk.session?.id).toBe("sess_1");
    });
    const refreshCallsBefore = h.counts().nativeRefreshCalls;

    // A late fallback request carrying client_b:v1 comes back with rotated client_b:v2.
    await expect(
      h.applyFapiClientResponse({ id: "client_b", sessions: [], responseToken: tAnon2 }, tAnon1),
    ).rejects.toThrow("Rejected stale Clerk client response.");

    expect(await h.native.getDeviceToken()).toBe(tSignedIn);
    expect(h.counts().nativeRefreshCalls).toBe(refreshCallsBefore);
    expect(h.singletonClient.id).toBe("client_a");
    expect(h.clerk.session?.id).toBe("sess_1");
    expect(h.fallbackCache.store.get(CLERK_CLIENT_JWT_KEY)).toBe(tSignedIn);
  });

  it("returns sync-failed when native configuration rejects and retries configuration on a subsequent Try Again", async () => {
    const tSignedIn = makeClientToken("client_a", 1);
    let allowConfigure = false;

    const h = makeHarness({
      nativeToken: tSignedIn,
      nativeSignedIn: true,
      initialClient: { id: "client_b", sessions: [] },
      onConfigureNative: async () => {
        if (!allowConfigure) throw new Error("bridge configure failed");
      },
      fetchClient: async (token) =>
        token === tSignedIn
          ? { id: "client_a", sessions: [signedInSession], responseToken: tSignedIn }
          : { id: "client_b", sessions: [], responseToken: token },
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };

    // Initial route recovery fails closed when configureNative rejects.
    expect(await h.clerk.__internal_reconcileNativeAuth?.()).toBe("sync-failed");
    expect(h.clerk.session).toBeNull();

    // Once native configuration can succeed, Try Again retries configureNative and recovers sess_1.
    allowConfigure = true;
    expect(await h.clerk.__internal_reconcileNativeAuth?.()).toBe("signed-in");
    expect(h.clerk.client?.id).toBe("client_a");
    expect(h.clerk.session?.id).toBe("sess_1");
  });

  it("lets Clerk's own initial reload settle instead of overlapping a second reload at 4s", async () => {
    vi.useFakeTimers();
    const tSignedIn = makeClientToken("client_a", 1);
    const pendingReload = Promise.withResolvers<void>();

    const h = makeHarness({
      nativeToken: tSignedIn,
      nativeSignedIn: true,
      initialClient: null,
      fetchClient: async () => {
        await pendingReload.promise;
        return { id: "client_a", sessions: [signedInSession], responseToken: tSignedIn };
      },
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };

    const recovery = h.clerk.__internal_reconcileNativeAuth?.();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.clerk.__internal_reloadInitialResources).toHaveBeenCalledTimes(1);
    expect(h.counts().jsFetchCalls).toBe(1);

    pendingReload.resolve();
    expect(await recovery).toBe("signed-in");
    expect(h.clerk.__internal_reloadInitialResources).toHaveBeenCalledTimes(1);
    expect(h.counts().jsFetchCalls).toBe(1);
    expect(h.clerk.session?.id).toBe("sess_1");
  });

  it("preserves native's signed-in token when an anonymous JS response arrives before native saves its rotation", async () => {
    const t1 = makeClientToken("client_a", 1);
    const t2 = makeClientToken("client_a", 2);
    const tAnon = makeClientToken("client_b", 1);

    const h = makeHarness({
      nativeToken: t1,
      nativeSignedIn: true,
      initialClient: { id: "client_a", sessions: [signedInSession] },
      fetchClient: async (token) =>
        token === t2
          ? { id: "client_a", sessions: [signedInSession], responseToken: t2 }
          : { id: "client_a", sessions: [signedInSession], responseToken: t1 },
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };
    expect(await h.sync.tokenCache.getToken(CLERK_CLIENT_JWT_KEY)).toBe(t1);

    // Server rotated native's t1->t2, but JS's retired-token response (client_b) arrives before native saves t2.
    await expect(
      h.applyFapiClientResponse({ id: "client_b", sessions: [], responseToken: tAnon }, t1, true),
    ).rejects.toThrow("Rejected stale Clerk client response.");

    // Native storage still holds t1 so native's pending t1->t2 CAS succeeds.
    expect(await h.native.getDeviceToken()).toBe(t1);
    expect(await h.native.setDeviceToken(t2, t1)).toBe(true);
    expect(await h.native.getDeviceToken()).toBe(t2);
    expect(h.singletonClient.id).toBe("client_a");
    expect(h.clerk.session?.id).toBe("sess_1");
  });

  it("disallows reclaim for requests whose token came from the fallback cache even if native used that client earlier", async () => {
    const tB1 = makeClientToken("client_b", 1);
    const tB2 = makeClientToken("client_b", 2);
    const tA1 = makeClientToken("client_a", 1);

    const h = makeHarness({
      nativeToken: tB1,
      nativeSignedIn: false,
      fallbackTokens: { [CLERK_CLIENT_JWT_KEY]: tB1 },
      initialClient: { id: "client_b", sessions: [] },
      fetchClient: async () => ({
        id: "client_a",
        sessions: [signedInSession],
        responseToken: tA1,
      }),
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };
    // Native initially used client_b:v1.
    expect(await h.sync.tokenCache.getClientToken()).toEqual({ token: tB1, fromNative: true });
    await h.idle();

    // Native later adopts signed-in client_a:v1 while fallback cache still holds client_b:v1.
    h.setNativeState({ token: tA1, signedIn: true });
    h.singletonClient.fromJSON({ id: "client_a", sessions: [signedInSession] });
    h.clerk.session = signedInSession;

    // A transient native read error falls back to the cached client_b:v1 token.
    vi.mocked(h.native.getDeviceToken).mockRejectedValueOnce(new Error("Keychain read failed"));
    const read = await h.sync.tokenCache.getClientToken();
    expect(read).toEqual({ token: tB1, fromNative: false });

    const refreshCallsBefore = h.counts().nativeRefreshCalls;

    // Both per-request provenance (fromNative: false) and 2-arg saveClientToken reject reclaim of client_b:v2 over client_a:v1.
    await expect(
      h.applyFapiClientResponse(
        { id: "client_b", sessions: [], responseToken: tB2 },
        read.token,
        read.fromNative,
      ),
    ).rejects.toThrow("Rejected stale Clerk client response.");
    await expect(
      h.applyFapiClientResponse({ id: "client_b", sessions: [], responseToken: tB2 }, read.token),
    ).rejects.toThrow("Rejected stale Clerk client response.");

    expect(await h.native.getDeviceToken()).toBe(tA1);
    expect(h.counts().nativeRefreshCalls).toBe(refreshCallsBefore);
    expect(h.singletonClient.id).toBe("client_a");
    expect(h.clerk.session?.id).toBe("sess_1");
  });

  it("aborts and drains an in-flight /client request when /environment fails during initial reload", async () => {
    vi.useFakeTimers();
    const tSignedIn = makeClientToken("client_a", 1);
    let reloadAttempt = 0;
    let firstClientAborted = false;
    let firstClientSettledBeforeSecondAttempt = false;
    let firstClientSettled = false;

    const h = makeHarness({
      nativeToken: tSignedIn,
      nativeSignedIn: true,
      initialClient: null,
      fetchClient: async () => ({
        id: "client_a",
        sessions: [signedInSession],
        responseToken: tSignedIn,
      }),
    });

    const fapiClient: FapiClientStub = {
      request: async (requestInit) => {
        if (requestInit.path === "/environment") {
          if (reloadAttempt === 1) throw new Error("Environment 503");
          return { payload: { object: "environment" } };
        }
        if (requestInit.path === "/client") {
          if (reloadAttempt === 1) {
            return await new Promise((_resolve, reject) => {
              requestInit.signal?.addEventListener("abort", () => {
                firstClientAborted = true;
                firstClientSettled = true;
                reject(new Error("Aborted"));
              });
            });
          }
          firstClientSettledBeforeSecondAttempt = firstClientSettled;
          return { payload: { id: "client_a", sessions: [signedInSession] } };
        }
        throw new Error(`Unexpected path: ${String(requestInit.path)}`);
      },
    };
    h.clerk.getFapiClient = () => fapiClient;
    h.clerk.__internal_reloadInitialResources = vi.fn(async () => {
      reloadAttempt += 1;
      const internalController = new AbortController();
      const [, clientResp] = await Promise.all([
        fapiClient.request({ path: "/environment", signal: internalController.signal }),
        fapiClient
          .request({ path: "/client", signal: internalController.signal })
          .then((resp) =>
            h.singletonClient.fromJSON((resp as { readonly payload: FakeClientPayload }).payload),
          ),
      ]);
      h.clerk.updateClient(clientResp);
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };

    const recovery = h.clerk.__internal_reconcileNativeAuth?.();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await recovery).toBe("signed-in");
    expect(firstClientAborted).toBe(true);
    expect(firstClientSettledBeforeSecondAttempt).toBe(true);
    expect(h.clerk.session?.id).toBe("sess_1");
  });

  it("keeps native's seed token during late startup handoff when native auth state is unknown or signed in", async () => {
    vi.useFakeTimers();
    const t1 = makeClientToken("client_a", 1);
    const t2 = makeClientToken("client_a", 2);
    const tAnon = makeClientToken("client_b", 1);

    let releaseConfigure!: () => void;
    const delayConfigureNative = new Promise<void>((resolve) => {
      releaseConfigure = resolve;
    });

    const h = makeHarness({
      nativeToken: t1,
      nativeSignedIn: true,
      nativeLoaded: false,
      fallbackTokens: { [CLERK_CLIENT_JWT_KEY]: t1 },
      initialClient: null,
      delayConfigureNative,
      fetchClient: async (token) =>
        token === t2
          ? { id: "client_a", sessions: [signedInSession], responseToken: t2 }
          : { id: "client_b", sessions: [], responseToken: tAnon },
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };

    // Startup hits 3s timeout; JS falls back to seed t1, gets anonymous client_b, and saves tAnon to fallbackCache.
    const loadPromise = h.clerk.__internal_reloadInitialResources();
    await vi.advanceTimersByTimeAsync(3_000);
    await loadPromise;
    expect(h.fallbackCache.store.get(CLERK_CLIENT_JWT_KEY)).toBe(tAnon);

    // Native configuration finishes while native still holds t1 and auth state is not yet loaded.
    releaseConfigure();
    await vi.advanceTimersByTimeAsync(0);

    // Late handoff must not overwrite native's t1 with tAnon; native's pending t1->t2 CAS succeeds.
    expect(await h.native.getDeviceToken()).toBe(t1);
    expect(await h.native.setDeviceToken(t2, t1)).toBe(true);
    expect(await h.native.getDeviceToken()).toBe(t2);
    expect(h.fallbackCache.store.get(CLERK_CLIENT_JWT_KEY)).toBe(t1);
  });

  it("rejects a late signed-out response echoing t1 when native already holds t2 for the same clientId", async () => {
    const t1 = makeClientToken("client_a", 1);
    const t2 = makeClientToken("client_a", 2);

    const h = makeHarness({
      nativeToken: t2,
      nativeSignedIn: true,
      initialClient: { id: "client_a", sessions: [signedInSession] },
      fetchClient: async () => ({
        id: "client_a",
        sessions: [signedInSession],
        responseToken: t2,
      }),
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };
    expect(await h.sync.tokenCache.getToken(CLERK_CLIENT_JWT_KEY)).toBe(t2);

    // A slow pre-sign-in response echoes t1 with sessions: [] while native has already rotated to t2.
    await expect(
      h.applyFapiClientResponse({ id: "client_a", sessions: [], responseToken: t1 }, t1, true),
    ).rejects.toThrow("Rejected stale Clerk client response.");

    expect(h.singletonClient.signedInSessions).toEqual([signedInSession]);
    expect(h.clerk.session?.id).toBe("sess_1");
    await vi.waitFor(() => {
      expect(h.counts().jsFetchCalls).toBe(1);
    });
    expect(h.sessionEmissions).not.toContain(null);
  });

  it("does not leave an aborted fapiClient.request wrapper behind after a 401 nested pull times out", async () => {
    vi.useFakeTimers();
    const tSignedIn = makeClientToken("client_a", 1);
    let clientRequestCount = 0;

    const h = makeHarness({
      nativeToken: tSignedIn,
      nativeSignedIn: true,
      initialClient: { id: "client_a", sessions: [signedInSession] },
      fetchClient: async () => ({
        id: "client_a",
        sessions: [signedInSession],
        responseToken: tSignedIn,
      }),
    });

    const baseRequest: FapiClientStub["request"] = async (requestInit) => {
      clientRequestCount += 1;
      if (clientRequestCount === 1) {
        // First /client call returns 401, triggering handleUnauthenticated -> nested pull().
        await h.clerk.handleUnauthenticated();
        throw new Error("HTTP 401");
      }
      if (clientRequestCount === 2) {
        // Nested pull's /client stalls until aborted by the outer timeout.
        return await new Promise((_resolve, reject) => {
          requestInit.signal?.addEventListener("abort", () => reject(new Error("Aborted")));
        });
      }
      // Subsequent /client requests after recovery succeed cleanly.
      return { payload: { id: "client_a", sessions: [signedInSession] } };
    };
    const fapiClient: FapiClientStub = { request: baseRequest };
    h.clerk.getFapiClient = () => fapiClient;
    h.singletonClient.fetch = async (fetchOptions) => {
      const resp = (await fapiClient.request({
        path: "/client",
        signal: fetchOptions?.abortSignal,
      })) as { readonly payload: FakeClientPayload };
      return h.singletonClient.fromJSON(resp.payload);
    };

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };
    expect(await h.sync.tokenCache.getToken(CLERK_CLIENT_JWT_KEY)).toBe(tSignedIn);
    await h.idle();

    h.emitNative("clerkNativeClientInvalidated");
    await vi.advanceTimersByTimeAsync(10_000);
    await h.idle();

    // fapiClient.request must be restored to baseRequest and subsequent /client calls must succeed.
    expect(fapiClient.request).toBe(baseRequest);
    await expect(fapiClient.request({ path: "/client" })).resolves.toEqual({
      payload: { id: "client_a", sessions: [signedInSession] },
    });
  });

  it("preserves a signed-in native client B against a late rotation for native-origin client A", async () => {
    const tA1 = makeClientToken("client_a", 1);
    const tA2 = makeClientToken("client_a", 2);
    const tB1 = makeClientToken("client_b", 1);

    const h = makeHarness({
      nativeToken: tA1,
      nativeSignedIn: false,
      initialClient: { id: "client_a", sessions: [] },
      fetchClient: async () => ({
        id: "client_b",
        sessions: [signedInSession],
        responseToken: tB1,
      }),
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };
    const read = await h.sync.tokenCache.getClientToken();
    expect(read).toEqual({ token: tA1, fromNative: true });
    await h.idle();

    // Native signs in on client_b while JS's earlier client_a:v1 request is still in flight.
    h.setNativeState({ token: tB1, signedIn: true });
    h.singletonClient.fromJSON({ id: "client_b", sessions: [signedInSession] });
    h.clerk.session = signedInSession;
    const refreshCallsBefore = h.counts().nativeRefreshCalls;

    // Late rotation client_a:v1 -> client_a:v2 must NOT reclaim over signed-in native client_b.
    await expect(
      h.applyFapiClientResponse(
        { id: "client_a", sessions: [], responseToken: tA2 },
        read.token,
        read.fromNative,
      ),
    ).rejects.toThrow("Rejected stale Clerk client response.");

    expect(await h.native.getDeviceToken()).toBe(tB1);
    expect(h.counts().nativeRefreshCalls).toBe(refreshCallsBefore);
    expect(h.singletonClient.id).toBe("client_b");
    expect(h.clerk.session?.id).toBe("sess_1");
  });

  it("rejects an unverified response and queues a pull when reading the native device token fails", async () => {
    const t1 = makeClientToken("client_a", 1);
    const t2 = makeClientToken("client_a", 2);

    const h = makeHarness({
      nativeToken: t2,
      nativeSignedIn: true,
      initialClient: { id: "client_a", sessions: [signedInSession] },
      fetchClient: async () => ({
        id: "client_a",
        sessions: [signedInSession],
        responseToken: t2,
      }),
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };
    expect(await h.sync.tokenCache.getToken(CLERK_CLIENT_JWT_KEY)).toBe(t2);
    await h.idle();

    // Equal-token path: native.getDeviceToken() rejects -> must reject rather than treating failure as empty.
    vi.mocked(h.native.getDeviceToken).mockRejectedValueOnce(new Error("Keychain read failed"));
    await expect(
      h.applyFapiClientResponse({ id: "client_a", sessions: [], responseToken: t1 }, t1, true),
    ).rejects.toThrow("Could not verify native Clerk device token.");

    expect(h.singletonClient.signedInSessions).toEqual([signedInSession]);
    expect(h.clerk.session?.id).toBe("sess_1");

    // Failed-write path: setDeviceToken returns false and getDeviceToken rejects -> must reject too.
    await h.idle();
    vi.mocked(h.native.getDeviceToken).mockRejectedValueOnce(new Error("Keychain read failed"));
    await expect(
      h.applyFapiClientResponse(
        { id: "client_a", sessions: [], responseToken: makeClientToken("client_a", 3) },
        t1,
        true,
      ),
    ).rejects.toThrow("Could not verify native Clerk device token.");

    expect(h.singletonClient.signedInSessions).toEqual([signedInSession]);
    expect(h.clerk.session?.id).toBe("sess_1");
  });

  it("bounds draining a stalled request that ignores fetch abort so retry recovers and rejects its late response", async () => {
    vi.useFakeTimers();
    const tSignedIn = makeClientToken("client_a", 1);
    const stalledFirstRequest = Promise.withResolvers<{ readonly payload: FakeClientPayload }>();
    let requestAttempt = 0;

    const h = makeHarness({
      nativeToken: tSignedIn,
      nativeSignedIn: true,
      initialClient: { id: "client_a", sessions: [] },
      fetchClient: async () => ({
        id: "client_a",
        sessions: [signedInSession],
        responseToken: tSignedIn,
      }),
    });

    const fapiClient: FapiClientStub = {
      request: async () => {
        requestAttempt += 1;
        if (requestAttempt === 1) {
          // Ignores abortSignal (simulating a stalled token hook).
          return await stalledFirstRequest.promise;
        }
        return { payload: { id: "client_a", sessions: [signedInSession] } };
      },
    };
    h.clerk.getFapiClient = () => fapiClient;
    h.singletonClient.fetch = async (fetchOptions) => {
      const resp = (await fapiClient.request({
        path: "/client",
        signal: fetchOptions?.abortSignal,
      })) as { readonly payload: FakeClientPayload };
      return h.singletonClient.fromJSON(resp.payload);
    };

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };

    const recovery = h.clerk.__internal_reconcileNativeAuth?.();
    // 4s fetch timeout + 500ms bounded drain + 300ms retry delay -> attempt 2 recovers inside 8s.
    await vi.advanceTimersByTimeAsync(5_500);
    expect(await recovery).toBe("signed-in");
    expect(h.clerk.session?.id).toBe("sess_1");

    // If the stalled first request later resolves with sessions: [], the aborted wrapper rejects it before fromJSON runs.
    stalledFirstRequest.resolve({ payload: { id: "client_a", sessions: [] } });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.singletonClient.signedInSessions).toEqual([signedInSession]);
    expect(h.clerk.session?.id).toBe("sess_1");
  });

  it("aborts a stalled setActive request during recovery so Try Again does not wedge in waitForIdle", async () => {
    vi.useFakeTimers();
    const tSignedIn = makeClientToken("client_a", 1);
    let allowTouch = false;
    let touchAttempts = 0;
    let abortedTouches = 0;

    const h = makeHarness({
      nativeToken: tSignedIn,
      nativeSignedIn: true,
      initialClient: { id: "client_a", sessions: [] },
      fetchClient: async () => ({
        id: "client_a",
        sessions: [signedInSession],
        responseToken: tSignedIn,
      }),
    });

    const fapiClient: FapiClientStub = {
      request: async (requestInit) => {
        if (requestInit.path === "/client") {
          return { payload: { id: "client_a", sessions: [signedInSession] } };
        }
        if (requestInit.path === "/client/sessions/sess_1/touch") {
          touchAttempts += 1;
          if (!allowTouch) {
            return await new Promise((_resolve, reject) => {
              requestInit.signal?.addEventListener("abort", () => {
                abortedTouches += 1;
                reject(new Error("Aborted"));
              });
            });
          }
          return { payload: { id: "sess_1" } };
        }
        throw new Error(`Unexpected path: ${String(requestInit.path)}`);
      },
    };
    h.clerk.getFapiClient = () => fapiClient;
    h.singletonClient.fetch = async (fetchOptions) => {
      const resp = (await fapiClient.request({
        path: "/client",
        signal: fetchOptions?.abortSignal,
      })) as { readonly payload: FakeClientPayload };
      return h.singletonClient.fromJSON(resp.payload);
    };
    h.clerk.setActive = vi.fn(async ({ session }) => {
      h.clerk.__internal_setActiveInProgress = true;
      try {
        if (session) {
          await fapiClient.request({ path: `/client/sessions/${session.id}/touch` });
        }
        h.clerk.session = session;
      } finally {
        h.clerk.__internal_setActiveInProgress = false;
      }
    });

    using _detach = { [Symbol.dispose]: h.sync.attach(h.clerk) };

    // AuthView recovery stalls inside setActive() -> aborts at 4s and returns sync-failed without wedging fromNative.
    const firstAttempt = h.clerk.__internal_reconcileNativeAuth?.();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await firstAttempt).toBe("sync-failed");
    expect(abortedTouches).toBeGreaterThanOrEqual(1);
    expect(h.clerk.__internal_setActiveInProgress).toBe(false);
    expect(h.clerk.session).toBeNull();

    // Try Again runs immediately once touch succeeds and activates sess_1 cleanly.
    const attemptsBeforeRetry = touchAttempts;
    allowTouch = true;
    expect(await h.clerk.__internal_reconcileNativeAuth?.()).toBe("signed-in");
    expect(touchAttempts).toBe(attemptsBeforeRetry + 1);
    expect(h.clerk.session?.id).toBe("sess_1");
  });
});
