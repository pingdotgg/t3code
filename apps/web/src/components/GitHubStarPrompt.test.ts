import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type ClientSettings,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import type { toastManager } from "./ui/toast";

interface MockEnvState {
  phase: "connected" | "disconnected";
  generation: number;
  settings: ServerSettings | null;
  scopes: ReadonlyArray<AuthEnvironmentScope>;
  legacyServer?: boolean;
  failUpdateRemaining?: number;
  deferUpdate?: Promise<void> | null;
}

const {
  add,
  update,
  closeToast,
  toastCallbacks,
  openExternal,
  sourceControlCommands,
  serverCommands,
  starred,
  page,
  registryState,
  clientSettingsState,
  serverUpdateCalls,
} = vi.hoisted(() => ({
  add: vi.fn<typeof toastManager.add>(),
  update: vi.fn<typeof toastManager.update>(),
  closeToast: vi.fn<typeof toastManager.close>(),
  toastCallbacks: new Map<string, (() => void) | undefined>(),
  openExternal: vi.fn(async (_url: string) => {}),
  sourceControlCommands: { checkStarred: Symbol("checkStarred"), star: Symbol("star") },
  serverCommands: { updateSettings: Symbol("updateSettings") },
  starred: {
    value: false,
    failed: false,
    starWorks: true,
    deferStar: null as Promise<void> | null,
    duringCheck: () => {},
  },
  page: {
    focused: true,
    activeElement: null as { matches: (selector: string) => boolean } | null,
    events: new EventTarget(),
  },
  registryState: {
    registry: null as AtomRegistry.AtomRegistry | null,
    catalogAtom: null as Atom.Writable<
      { readonly entries: ReadonlyMap<EnvironmentId, { readonly environmentId: EnvironmentId }> },
      { readonly entries: ReadonlyMap<EnvironmentId, { readonly environmentId: EnvironmentId }> }
    > | null,
    connectionAtoms: new Map<
      EnvironmentId,
      Atom.Writable<
        AsyncResult.AsyncResult<{ readonly phase: string; readonly generation: number }>,
        AsyncResult.AsyncResult<{ readonly phase: string; readonly generation: number }>
      >
    >(),
    settingsAtoms: new Map<EnvironmentId, Atom.Writable<ServerSettings | null>>(),
    sessionAtoms: new Map<
      EnvironmentId,
      Atom.Writable<AsyncResult.AsyncResult<AuthSessionState>>
    >(),
    envs: new Map<EnvironmentId, MockEnvState>(),
  },
  clientSettingsState: {
    value: null as ClientSettings | null,
    hydrated: true,
    hydrateError: null as Error | null,
    persistError: null as Error | null,
    listeners: new Set<() => void>(),
    hydrationListeners: new Set<() => void>(),
  },
  serverUpdateCalls: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  }>,
}));

function getConnectionAtom(environmentId: EnvironmentId) {
  let atom = registryState.connectionAtoms.get(environmentId);
  if (!atom) {
    atom = Atom.make<
      AsyncResult.AsyncResult<{ readonly phase: string; readonly generation: number }>
    >(AsyncResult.initial()).pipe(Atom.keepAlive);
    registryState.connectionAtoms.set(environmentId, atom);
  }
  return atom;
}

function getSettingsAtom(environmentId: EnvironmentId) {
  let atom = registryState.settingsAtoms.get(environmentId);
  if (!atom) {
    atom = Atom.make<ServerSettings | null>(null).pipe(Atom.keepAlive);
    registryState.settingsAtoms.set(environmentId, atom);
  }
  return atom;
}

function getSessionAtom(environmentId: EnvironmentId) {
  let atom = registryState.sessionAtoms.get(environmentId);
  if (!atom) {
    atom = Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(AsyncResult.initial()).pipe(
      Atom.keepAlive,
    );
    registryState.sessionAtoms.set(environmentId, atom);
  }
  return atom;
}

vi.mock("./ui/toast", () => ({ toastManager: { add, update, close: closeToast } }));
vi.mock("../localApi", () => ({ readLocalApi: () => ({ shell: { openExternal } }) }));
vi.mock("../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: Atom.Atom<unknown>) => registryState.registry!.get(atom),
    subscribe: (
      atom: Atom.Atom<unknown>,
      listener: (value: unknown) => void,
      options?: { readonly immediate?: boolean },
    ) => registryState.registry!.subscribe(atom, listener, options),
  },
}));
vi.mock("../connection/catalog", () => ({
  environmentCatalog: {
    get catalogValueAtom() {
      return registryState.catalogAtom!;
    },
    stateAtom: (environmentId: EnvironmentId) => getConnectionAtom(environmentId),
  },
}));
vi.mock("../state/server", () => ({
  serverEnvironment: {
    settingsValueAtom: (environmentId: EnvironmentId) => getSettingsAtom(environmentId),
    updateSettings: serverCommands.updateSettings,
  },
}));
vi.mock("../state/session", async () => {
  const { sessionGrantsScope } = await import("@t3tools/contracts");
  return {
    environmentSession: {
      sessionStateAtom: (environmentId: EnvironmentId) => getSessionAtom(environmentId),
    },
    sessionHasScope: (
      result: AsyncResult.AsyncResult<AuthSessionState, unknown>,
      scope: AuthEnvironmentScope,
    ) => {
      const session = AsyncResult.getOrElse(result, () => null);
      return result._tag !== "Failure" && session !== null && sessionGrantsScope(session, scope);
    },
  };
});
vi.mock("../hooks/useSettings", () => ({
  ensureClientSettingsHydrated: async () => {
    if (clientSettingsState.hydrateError) throw clientSettingsState.hydrateError;
    if (!clientSettingsState.hydrated) {
      clientSettingsState.hydrated = true;
      for (const listener of clientSettingsState.hydrationListeners) listener();
    }
  },
  getClientSettings: () => clientSettingsState.value!,
  isClientSettingsHydrated: () => clientSettingsState.hydrated,
  persistClientSettingsUpdate: async (updateFn: (current: ClientSettings) => ClientSettings) => {
    if (clientSettingsState.hydrateError) throw clientSettingsState.hydrateError;
    if (!clientSettingsState.hydrated) {
      clientSettingsState.hydrated = true;
      for (const listener of clientSettingsState.hydrationListeners) listener();
    }
    const next = updateFn(clientSettingsState.value!);
    if (clientSettingsState.persistError) throw clientSettingsState.persistError;
    clientSettingsState.value = next;
    for (const listener of clientSettingsState.listeners) listener();
    return next;
  },
  subscribeClientSettings: (listener: () => void) => {
    clientSettingsState.listeners.add(listener);
    return () => {
      clientSettingsState.listeners.delete(listener);
    };
  },
  subscribeClientSettingsHydration: (listener: () => void) => {
    clientSettingsState.hydrationListeners.add(listener);
    return () => {
      clientSettingsState.hydrationListeners.delete(listener);
    };
  },
}));
vi.mock("../state/sourceControl", () => ({ sourceControlEnvironment: sourceControlCommands }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: async (
    _registry: unknown,
    command: unknown,
    request: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly patch?: ServerSettingsPatch };
    },
  ) => {
    if (command === sourceControlCommands.star) {
      if (starred.deferStar) await starred.deferStar;
      return { _tag: "Success", value: starred.starWorks };
    }
    if (command === sourceControlCommands.checkStarred) {
      starred.duringCheck();
      return starred.failed ? { _tag: "Failure" } : { _tag: "Success", value: starred.value };
    }
    if (command === serverCommands.updateSettings) {
      const patch = request.input.patch ?? {};
      serverUpdateCalls.push({ environmentId: request.environmentId, patch });
      const env = registryState.envs.get(request.environmentId);
      if (!env || env.settings === null) return { _tag: "Failure" };
      const legacy = env.legacyServer;
      if (env.deferUpdate) await env.deferUpdate;
      if ((env.failUpdateRemaining ?? 0) > 0) {
        env.failUpdateRemaining = (env.failUpdateRemaining ?? 0) - 1;
        return { _tag: "Failure" };
      }
      if (legacy) {
        return { _tag: "Success", value: env.settings };
      }
      const next: ServerSettings = {
        ...env.settings,
        ...(patch.githubStarPromptDismissed !== undefined
          ? { githubStarPromptDismissed: patch.githubStarPromptDismissed }
          : {}),
      };
      env.settings = next;
      registryState.registry!.set(getSettingsAtom(request.environmentId), next);
      return { _tag: "Success", value: next };
    }
    return { _tag: "Failure" };
  },
}));

const environmentId = EnvironmentId.make("environment-1");
const environment2Id = EnvironmentId.make("environment-2");
const IDLE_MS = 30_000;

function setEnvironment(id: EnvironmentId, state: Partial<MockEnvState> = {}) {
  const previous = registryState.envs.get(id);
  const next: MockEnvState = {
    phase: state.phase ?? previous?.phase ?? "connected",
    generation: state.generation ?? previous?.generation ?? 1,
    settings:
      state.settings !== undefined
        ? state.settings
        : (previous?.settings ?? { ...DEFAULT_SERVER_SETTINGS }),
    scopes: state.scopes ??
      previous?.scopes ?? [AuthOrchestrationReadScope, AuthSettingsWriteScope],
    legacyServer: state.legacyServer ?? previous?.legacyServer ?? false,
    failUpdateRemaining: state.failUpdateRemaining ?? previous?.failUpdateRemaining ?? 0,
    ...(state.deferUpdate !== undefined
      ? { deferUpdate: state.deferUpdate }
      : previous?.deferUpdate !== undefined
        ? { deferUpdate: previous.deferUpdate }
        : {}),
  };
  registryState.envs.set(id, next);
  const registry = registryState.registry!;
  registry.set(
    getConnectionAtom(id),
    AsyncResult.success({ phase: next.phase, generation: next.generation }),
  );
  registry.set(getSettingsAtom(id), next.settings);
  registry.set(
    getSessionAtom(id),
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "desktop-managed-local" as const,
        bootstrapMethods: ["desktop-bootstrap"] as const,
        sessionMethods: ["bearer-access-token"] as const,
        sessionCookieName: "t3_session",
      },
      sessionMethod: "bearer-access-token" as const,
      scopes: next.scopes,
    } satisfies AuthSessionState),
  );
  registry.set(registryState.catalogAtom!, {
    entries: new Map(
      [...registryState.envs.keys()].map((envId) => [envId, { environmentId: envId }]),
    ),
  });
}

function removeEnvironment(id: EnvironmentId) {
  registryState.envs.delete(id);
  const registry = registryState.registry!;
  registry.set(getConnectionAtom(id), AsyncResult.initial());
  registry.set(getSettingsAtom(id), null);
  registry.set(getSessionAtom(id), AsyncResult.initial());
  registry.set(registryState.catalogAtom!, {
    entries: new Map(
      [...registryState.envs.keys()].map((envId) => [envId, { environmentId: envId }]),
    ),
  });
}

function setup({
  sent = 0,
  writable = true,
  writableKeys = undefined as ((key: string) => boolean) | undefined,
  alreadyStarred = false,
  clientDismissed = false,
  clientHydrated = true,
  clientHydrateError = null as Error | null,
  clientPersistError = null as Error | null,
  serverDismissed = false,
  serverSettingsLoaded = true,
  serverScopes = [
    AuthOrchestrationReadScope,
    AuthSettingsWriteScope,
  ] as ReadonlyArray<AuthEnvironmentScope>,
  legacyServer = false,
  localDismissed = false,
} = {}) {
  vi.clearAllTimers();
  let nextToastId = 0;
  toastCallbacks.clear();
  add.mockReset().mockImplementation((options) => {
    const id = `toast-${++nextToastId}`;
    toastCallbacks.set(id, options.onClose);
    return id;
  });
  update.mockReset();
  closeToast.mockReset().mockImplementation((id) => {
    if (id === undefined) return;
    const onClose = toastCallbacks.get(id);
    toastCallbacks.delete(id);
    onClose?.();
  });
  openExternal.mockClear();
  serverUpdateCalls.length = 0;
  starred.value = alreadyStarred;
  starred.failed = false;
  starred.starWorks = true;
  starred.deferStar = null;
  starred.duringCheck = () => {};
  page.focused = true;
  page.activeElement = null;
  page.events = new EventTarget();

  registryState.registry = AtomRegistry.make();
  registryState.catalogAtom = Atom.make<{
    readonly entries: ReadonlyMap<EnvironmentId, { readonly environmentId: EnvironmentId }>;
  }>({
    entries: new Map(),
  }).pipe(Atom.keepAlive);
  registryState.connectionAtoms.clear();
  registryState.settingsAtoms.clear();
  registryState.sessionAtoms.clear();
  registryState.envs.clear();
  setEnvironment(environmentId, {
    settings: serverSettingsLoaded
      ? { ...DEFAULT_SERVER_SETTINGS, githubStarPromptDismissed: serverDismissed }
      : null,
    scopes: serverScopes,
    legacyServer,
  });

  clientSettingsState.value = {
    ...DEFAULT_CLIENT_SETTINGS,
    githubStarPromptDismissed: clientDismissed,
  };
  clientSettingsState.hydrated = clientHydrated;
  clientSettingsState.hydrateError = clientHydrateError;
  clientSettingsState.persistError = clientPersistError;
  clientSettingsState.listeners.clear();
  clientSettingsState.hydrationListeners.clear();

  const store = new Map<string, string>([["t3code:github-star-prompt:sent", String(sent)]]);
  if (localDismissed) store.set("t3code:github-star-prompt:dismissed", "true");
  vi.stubGlobal("document", {
    hasFocus: () => page.focused,
    get activeElement() {
      return page.activeElement;
    },
  });
  vi.stubGlobal("window", {
    addEventListener: page.events.addEventListener.bind(page.events),
    removeEventListener: page.events.removeEventListener.bind(page.events),
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (!writable || (writableKeys !== undefined && !writableKeys(key))) {
          throw new Error("QuotaExceededError");
        }
        store.set(key, value);
      },
    },
  });
  return store;
}

// A fresh module import stands in for an app reload; storage and settings survive it.
async function startSession() {
  vi.resetModules();
  const session = await import("./GitHubStarPrompt");
  return {
    session,
    // Sends a prompt, then leaves the page idle long enough to ask.
    send: async (targetId: EnvironmentId = environmentId) => {
      const sent = session.recordPromptSent(targetId);
      await vi.advanceTimersByTimeAsync(IDLE_MS);
      await sent;
      await vi.advanceTimersByTimeAsync(0);
    },
    sendWithoutWaiting: (targetId: EnvironmentId = environmentId) =>
      void session.recordPromptSent(targetId),
  };
}

// The toast's handlers ignore their click event.
const click = (props: unknown) => (props as { onClick: () => unknown }).onClick();

describe("recordPromptSent", () => {
  vi.useFakeTimers();

  it("asks only after the focused page is idle", async () => {
    setup({ sent: 5 });
    (await startSession()).sendWithoutWaiting();
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    page.events.dispatchEvent(new Event("keydown"));
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(add).not.toHaveBeenCalled();

    page.focused = false;
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(add).not.toHaveBeenCalled();

    page.focused = true;
    page.activeElement = { matches: (selector) => selector.includes("iframe") };
    page.events.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(add).not.toHaveBeenCalled();

    page.activeElement = null;
    page.events.dispatchEvent(new Event("pointerdown"));
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(add).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("asks after five prompts, once per session until manually dismissed, then persists across all layers and survives clearing local storage", async () => {
    const store = setup();
    let session = await startSession();
    for (let sent = 0; sent < 5; sent++) await session.send();
    expect(add).not.toHaveBeenCalled();

    await session.send();
    await session.send();
    expect(add).toHaveBeenCalledOnce();
    expect(store.has("t3code:github-star-prompt:dismissed")).toBe(false);
    expect(clientSettingsState.value?.githubStarPromptDismissed).toBe(false);
    expect(registryState.envs.get(environmentId)?.settings?.githubStarPromptDismissed).toBe(false);

    // Reloading without dismissing asks once again in the next session.
    session = await startSession();
    await session.send();
    expect(add).toHaveBeenCalledTimes(2);
    expect(store.has("t3code:github-star-prompt:dismissed")).toBe(false);

    // Manually dismissing via the toast stamps localStorage, client settings, and server settings.
    add.mock.lastCall?.[0].onClose?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.get("t3code:github-star-prompt:dismissed")).toBe("true");
    expect(clientSettingsState.value?.githubStarPromptDismissed).toBe(true);
    expect(registryState.envs.get(environmentId)?.settings?.githubStarPromptDismissed).toBe(true);

    // Wiping localStorage and client settings (fresh browser / reinstall) still respects the server stamp.
    store.clear();
    store.set("t3code:github-star-prompt:sent", "5");
    clientSettingsState.value = { ...DEFAULT_CLIENT_SETTINGS, githubStarPromptDismissed: false };
    session = await startSession();
    for (let sent = 0; sent < 10; sent++) await session.send();
    expect(add).toHaveBeenCalledTimes(2);
    expect(store.get("t3code:github-star-prompt:dismissed")).toBe("true");
    expect(clientSettingsState.value?.githubStarPromptDismissed).toBe(true);
    vi.unstubAllGlobals();
  });

  it("never asks when localStorage is unwritable, and still persists manual dismissal to server settings if localStorage is full for DISMISSED_KEY", async () => {
    setup({ sent: 5, writable: false });
    await (await startSession()).send();
    expect(add).not.toHaveBeenCalled();

    // If localStorage is full for DISMISSED_KEY and client settings fail, manual dismissal still stamps server settings.
    setup({
      sent: 5,
      writableKeys: (key) => key === "t3code:github-star-prompt:sent",
      clientPersistError: new Error("QuotaExceededError"),
    });
    await (await startSession()).send();
    expect(add).toHaveBeenCalledOnce();
    expect(registryState.envs.get(environmentId)?.settings?.githubStarPromptDismissed).toBe(false);
    add.mock.lastCall?.[0].onClose?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(registryState.envs.get(environmentId)?.settings?.githubStarPromptDismissed).toBe(true);

    await (await startSession()).send();
    expect(add).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("skips until client settings hydrate and connected fleet server settings load, while counting sends and retrying once ready", async () => {
    setup({ sent: 5, clientHydrateError: new Error("read failed") });
    await (await startSession()).send();
    expect(add).not.toHaveBeenCalled();

    setup({ sent: 5, serverSettingsLoaded: false });
    await (await startSession()).send();
    expect(add).not.toHaveBeenCalled();

    // Sends while another connected server is still loading settings still count and can show once ready.
    const countingStore = setup({ sent: 4 });
    setEnvironment(environment2Id, { phase: "connected", settings: null });
    const waitingSession = await startSession();
    await waitingSession.send();
    expect(countingStore.get("t3code:github-star-prompt:sent")).toBe("5");
    expect(add).not.toHaveBeenCalled();
    await waitingSession.send();
    expect(countingStore.get("t3code:github-star-prompt:sent")).toBe("6");
    expect(add).not.toHaveBeenCalled();
    setEnvironment(environment2Id, {
      phase: "connected",
      settings: { ...DEFAULT_SERVER_SETTINGS, githubStarPromptDismissed: false },
    });
    await waitingSession.send();
    expect(add).toHaveBeenCalledOnce();

    // A connected server that appears mid-check without loaded settings blocks showing without locking out the session.
    setup({ sent: 5 });
    starred.duringCheck = () =>
      setEnvironment(environment2Id, { phase: "connected", settings: null });
    const midCheckSession = await startSession();
    await midCheckSession.send();
    expect(add).not.toHaveBeenCalled();
    starred.duringCheck = () => {};
    setEnvironment(environment2Id, {
      phase: "connected",
      settings: { ...DEFAULT_SERVER_SETTINGS, githubStarPromptDismissed: false },
    });
    await midCheckSession.send();
    expect(add).toHaveBeenCalledOnce();

    // Disconnected servers without loaded settings do not block asking.
    const store = setup({ sent: 5 });
    store.set("t3code:github-star-prompt:dismissed", "{malformed");
    setEnvironment(environment2Id, { phase: "disconnected", settings: null });
    await (await startSession()).send();
    expect(add).toHaveBeenCalledOnce();
    add.mock.lastCall?.[0].onClose?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.get("t3code:github-star-prompt:dismissed")).toBe("true");
    vi.unstubAllGlobals();
  });

  it("never asks once the environment's GitHub account starred the repo and stamps all stores", async () => {
    const store = setup({ sent: 5, alreadyStarred: true });
    await (await startSession()).send();
    expect(store.get("t3code:github-star-prompt:dismissed")).toBe("true");
    expect(clientSettingsState.value?.githubStarPromptDismissed).toBe(true);
    expect(registryState.envs.get(environmentId)?.settings?.githubStarPromptDismissed).toBe(true);

    starred.value = false;
    await (await startSession()).send();
    expect(add).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("skips an unavailable server check without permanently dismissing or suppressing later sends", async () => {
    const store = setup({ sent: 5 });
    starred.failed = true;
    const failedSession = await startSession();
    await failedSession.send();
    expect(add).not.toHaveBeenCalled();
    expect(store.has("t3code:github-star-prompt:dismissed")).toBe(false);
    expect(clientSettingsState.value?.githubStarPromptDismissed).toBe(false);
    expect(registryState.envs.get(environmentId)?.settings?.githubStarPromptDismissed).toBe(false);
    starred.failed = false;
    await failedSession.send();
    expect(add).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("never asks when another tab or another server dismisses it during the star check, and closes an open prompt when another server dismisses it", async () => {
    const store = setup({ sent: 5 });
    starred.duringCheck = () => store.set("t3code:github-star-prompt:dismissed", "true");
    await (await startSession()).send();
    expect(add).not.toHaveBeenCalled();

    setup({ sent: 5 });
    starred.duringCheck = () => {
      setEnvironment(environment2Id, {
        settings: { ...DEFAULT_SERVER_SETTINGS, githubStarPromptDismissed: true },
      });
    };
    await (await startSession()).send();
    expect(add).not.toHaveBeenCalled();

    // If the prompt is already open and another server reports a dismissal, close it automatically.
    setup({ sent: 5 });
    const openSession = await startSession();
    const stop = openSession.session.startGitHubStarPromptSync();
    await openSession.send();
    expect(add).toHaveBeenCalledOnce();
    const openToastId = add.mock.results[0]?.value;
    setEnvironment(environment2Id, {
      settings: { ...DEFAULT_SERVER_SETTINGS, githubStarPromptDismissed: true },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(closeToast).toHaveBeenCalledWith(openToastId);
    stop();
    vi.unstubAllGlobals();
  });

  it("propagates dismissal across the fleet when adding new servers, removing and re-adding legacy servers, handling transient failures, or recovering on a fresh install", async () => {
    // Legacy localStorage dismissal upgrades into client settings and existing + newly added servers.
    setup({ localDismissed: true, clientHydrated: false });
    const { session } = await startSession();
    const stop = session.startGitHubStarPromptSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(registryState.envs.get(environmentId)?.settings?.githubStarPromptDismissed).toBe(true);
    expect(clientSettingsState.value?.githubStarPromptDismissed).toBe(false);

    // Once client settings finish hydrating, client-settings.json gets stamped too.
    clientSettingsState.hydrated = true;
    for (const listener of clientSettingsState.hydrationListeners) listener();
    await vi.advanceTimersByTimeAsync(0);
    expect(clientSettingsState.value?.githubStarPromptDismissed).toBe(true);

    // Adding a brand-new environment to the fleet stamps it once it grants settings:write.
    setEnvironment(environment2Id, {
      settings: { ...DEFAULT_SERVER_SETTINGS, githubStarPromptDismissed: false },
      scopes: [AuthOrchestrationReadScope],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(registryState.envs.get(environment2Id)?.settings?.githubStarPromptDismissed).toBe(false);

    setEnvironment(environment2Id, {
      scopes: [AuthOrchestrationReadScope, AuthSettingsWriteScope],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(registryState.envs.get(environment2Id)?.settings?.githubStarPromptDismissed).toBe(true);

    // An older server that drops unknown keys is only attempted once per connection generation.
    const legacyId = EnvironmentId.make("environment-legacy");
    setEnvironment(legacyId, { legacyServer: true, generation: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(serverUpdateCalls.filter((call) => call.environmentId === legacyId)).toHaveLength(1);

    setEnvironment(legacyId, { legacyServer: true, generation: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(serverUpdateCalls.filter((call) => call.environmentId === legacyId)).toHaveLength(1);

    // Removing and re-adding the upgraded server (even at generation 1) retries and sticks.
    removeEnvironment(legacyId);
    await vi.advanceTimersByTimeAsync(0);
    setEnvironment(legacyId, { legacyServer: false, generation: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(registryState.envs.get(legacyId)?.settings?.githubStarPromptDismissed).toBe(true);

    // After upgrading and reconnecting (new generation), another legacy server retries and sticks.
    const upgradedId = EnvironmentId.make("environment-upgraded");
    setEnvironment(upgradedId, { legacyServer: true, generation: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(serverUpdateCalls.filter((call) => call.environmentId === upgradedId)).toHaveLength(1);
    setEnvironment(upgradedId, { legacyServer: false, generation: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(registryState.envs.get(upgradedId)?.settings?.githubStarPromptDismissed).toBe(true);

    // Reconnecting to an upgraded server while a legacy write is still in flight stamps the new connection.
    const reconnectingId = EnvironmentId.make("environment-reconnecting");
    let finishLegacyWrite!: () => void;
    setEnvironment(reconnectingId, {
      legacyServer: true,
      generation: 1,
      deferUpdate: new Promise<void>((resolve) => {
        finishLegacyWrite = resolve;
      }),
    });
    await vi.advanceTimersByTimeAsync(0);
    setEnvironment(reconnectingId, { legacyServer: false, generation: 2, deferUpdate: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(registryState.envs.get(reconnectingId)?.settings?.githubStarPromptDismissed).toBe(false);
    finishLegacyWrite();
    await vi.advanceTimersByTimeAsync(0);
    expect(registryState.envs.get(reconnectingId)?.settings?.githubStarPromptDismissed).toBe(true);

    // Removing and re-adding an upgraded server at generation 1 while a legacy write is still in flight stamps the replacement.
    const replacedId = EnvironmentId.make("environment-replaced");
    let finishReplacedLegacyWrite!: () => void;
    setEnvironment(replacedId, {
      legacyServer: true,
      generation: 1,
      deferUpdate: new Promise<void>((resolve) => {
        finishReplacedLegacyWrite = resolve;
      }),
    });
    await vi.advanceTimersByTimeAsync(0);
    removeEnvironment(replacedId);
    await vi.advanceTimersByTimeAsync(0);
    setEnvironment(replacedId, { legacyServer: false, generation: 1, deferUpdate: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(registryState.envs.get(replacedId)?.settings?.githubStarPromptDismissed).toBe(false);
    finishReplacedLegacyWrite();
    await vi.advanceTimersByTimeAsync(0);
    expect(registryState.envs.get(replacedId)?.settings?.githubStarPromptDismissed).toBe(true);

    // Transient server write failures retry with backoff on the same connection generation.
    const flakyId = EnvironmentId.make("environment-flaky");
    setEnvironment(flakyId, { generation: 1, failUpdateRemaining: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(registryState.envs.get(flakyId)?.settings?.githubStarPromptDismissed).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(registryState.envs.get(flakyId)?.settings?.githubStarPromptDismissed).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(registryState.envs.get(flakyId)?.settings?.githubStarPromptDismissed).toBe(true);

    // Restarting sync while a write is still in flight stamps the server once the old write settles.
    const restartId = EnvironmentId.make("environment-restart");
    let finishRestartWrite!: () => void;
    setEnvironment(restartId, {
      legacyServer: true,
      generation: 1,
      deferUpdate: new Promise<void>((resolve) => {
        finishRestartWrite = resolve;
      }),
    });
    await vi.advanceTimersByTimeAsync(0);
    stop();
    setEnvironment(restartId, { legacyServer: false, generation: 1, deferUpdate: null });
    const stopRestarted = session.startGitHubStarPromptSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(registryState.envs.get(restartId)?.settings?.githubStarPromptDismissed).toBe(false);
    finishRestartWrite();
    await vi.advanceTimersByTimeAsync(0);
    expect(registryState.envs.get(restartId)?.settings?.githubStarPromptDismissed).toBe(true);
    stopRestarted();

    // Fresh install connecting to an already-dismissed server pulls the stamp everywhere.
    const freshStore = setup({ serverDismissed: false });
    const { session: freshSession } = await startSession();
    const stopFresh = freshSession.startGitHubStarPromptSync();
    setEnvironment(environment2Id, {
      settings: { ...DEFAULT_SERVER_SETTINGS, githubStarPromptDismissed: true },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(freshStore.get("t3code:github-star-prompt:dismissed")).toBe("true");
    expect(clientSettingsState.value?.githubStarPromptDismissed).toBe(true);
    expect(registryState.envs.get(environmentId)?.settings?.githubStarPromptDismissed).toBe(true);
    stopFresh();
    vi.unstubAllGlobals();
  });

  it("stars on click, opens GitHub when starring fails, and asks for a click once the click expired", async () => {
    const store = setup({ sent: 5 });
    const starSession = await startSession();
    const stop = starSession.session.startGitHubStarPromptSync();
    await starSession.send();
    click(add.mock.lastCall?.[0].actionProps);
    await vi.advanceTimersByTimeAsync(0);
    expect(update.mock.lastCall?.[1]).toMatchObject({ title: "Thanks for the star!" });
    expect(store.get("t3code:github-star-prompt:dismissed")).toBe("true");
    expect(clientSettingsState.value?.githubStarPromptDismissed).toBe(true);
    expect(registryState.envs.get(environmentId)?.settings?.githubStarPromptDismissed).toBe(true);
    expect(closeToast).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    stop();

    const failStore = setup({ sent: 5 });
    starred.starWorks = false;
    await (await startSession()).send();
    click(add.mock.lastCall?.[0].actionProps);
    await vi.advanceTimersByTimeAsync(0);
    expect(openExternal).toHaveBeenCalledWith("https://github.com/pingdotgg/t3code");
    expect(failStore.get("t3code:github-star-prompt:dismissed")).toBe("true");
    expect(clientSettingsState.value?.githubStarPromptDismissed).toBe(true);
    expect(registryState.envs.get(environmentId)?.settings?.githubStarPromptDismissed).toBe(true);
    expect(update.mock.lastCall?.[1]).not.toMatchObject({
      actionProps: { children: "Open GitHub" },
    });

    const fallbackStore = setup({ sent: 5 });
    starred.starWorks = false;
    vi.stubGlobal("navigator", { userActivation: { isActive: false } });
    await (await startSession()).send();
    click(add.mock.lastCall?.[0].actionProps);
    await vi.advanceTimersByTimeAsync(0);
    const fallback = update.mock.lastCall?.[1];
    expect(fallback).toMatchObject({ actionProps: { children: "Open GitHub" } });
    expect(fallbackStore.has("t3code:github-star-prompt:dismissed")).toBe(false);
    expect(openExternal).not.toHaveBeenCalled();
    click(typeof fallback === "object" ? fallback.actionProps : undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(openExternal).toHaveBeenCalledOnce();
    expect(fallbackStore.get("t3code:github-star-prompt:dismissed")).toBe("true");
    expect(clientSettingsState.value?.githubStarPromptDismissed).toBe(true);
    expect(registryState.envs.get(environmentId)?.settings?.githubStarPromptDismissed).toBe(true);

    // Dismissing from another server also closes a leftover "Open GitHub" fallback toast.
    setup({ sent: 5 });
    starred.starWorks = false;
    vi.stubGlobal("navigator", { userActivation: { isActive: false } });
    const fallbackSyncSession = await startSession();
    const stopFallbackSync = fallbackSyncSession.session.startGitHubStarPromptSync();
    await fallbackSyncSession.send();
    const fallbackToastId = add.mock.results[0]?.value;
    click(add.mock.lastCall?.[0].actionProps);
    await vi.advanceTimersByTimeAsync(0);
    expect(closeToast).not.toHaveBeenCalled();
    setEnvironment(environment2Id, {
      settings: { ...DEFAULT_SERVER_SETTINGS, githubStarPromptDismissed: true },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(closeToast).toHaveBeenCalledWith(fallbackToastId);
    stopFallbackSync();

    // Dismissing from another server while a star request is pending closes the toast and skips fallback navigation.
    setup({ sent: 5 });
    starred.starWorks = false;
    vi.stubGlobal("navigator", { userActivation: { isActive: true } });
    let finishPendingStar!: () => void;
    starred.deferStar = new Promise<void>((resolve) => {
      finishPendingStar = resolve;
    });
    const pendingStarSession = await startSession();
    const stopPendingStarSync = pendingStarSession.session.startGitHubStarPromptSync();
    await pendingStarSession.send();
    const pendingToastId = add.mock.results[0]?.value;
    click(add.mock.lastCall?.[0].actionProps);
    expect(closeToast).not.toHaveBeenCalled();
    setEnvironment(environment2Id, {
      settings: { ...DEFAULT_SERVER_SETTINGS, githubStarPromptDismissed: true },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(closeToast).toHaveBeenCalledWith(pendingToastId);
    finishPendingStar();
    await vi.advanceTimersByTimeAsync(0);
    expect(openExternal).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    stopPendingStarSync();
    vi.unstubAllGlobals();
  });
});
