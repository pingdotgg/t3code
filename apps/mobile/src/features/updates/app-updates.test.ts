import { AppState, type AppStateStatus } from "react-native";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  createAppUpdateDeferral,
  installAppUpdateChecks,
  runAppUpdateCheck,
  type AppUpdateCheckState,
  type AppUpdateClient,
  type AppUpdateEnvironment,
} from "./app-updates";

const flushOutbox = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../state/thread-outbox", () => ({ flushThreadOutbox: flushOutbox }));
vi.mock("../../state/use-composer-drafts", () => ({ flushComposerDrafts: async () => {} }));

vi.mock("expo-updates", () => ({
  isEnabled: true,
  checkForUpdateAsync: vi.fn(),
  fetchUpdateAsync: vi.fn(),
  reloadAsync: vi.fn(),
}));

vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));

function makeUpdateClient(overrides: Partial<AppUpdateClient> = {}): AppUpdateClient {
  return {
    isEnabled: true,
    checkForUpdateAsync: vi.fn(async () => ({
      isAvailable: false,
      isRollBackToEmbedded: false,
    })),
    fetchUpdateAsync: vi.fn(async () => ({
      isNew: true,
      isRollBackToEmbedded: false,
    })),
    reloadAsync: vi.fn(async () => {}),
    ...overrides,
  };
}

type BackgroundInstall = Parameters<AppUpdateEnvironment["onNextBackground"]>[0];

function makeUpdateEnvironment(overrides: Partial<AppUpdateEnvironment> = {}): {
  readonly backgroundCallbacks: BackgroundInstall[];
  readonly environment: AppUpdateEnvironment;
  readonly foregroundStayCallbacks: Array<() => void>;
} {
  const backgroundCallbacks: BackgroundInstall[] = [];
  const foregroundStayCallbacks: Array<() => void> = [];
  return {
    backgroundCallbacks,
    foregroundStayCallbacks,
    environment: {
      confirmInstallNow: vi.fn(async () => true),
      flushPendingWrites: vi.fn(async () => {}),
      isSafeToRestartInBackground: vi.fn(async () => true),
      onNextBackground: vi.fn((apply: BackgroundInstall, _includeCurrent: boolean) => {
        backgroundCallbacks.push(apply);
      }),
      onForegroundStay: vi.fn((apply: () => void) => {
        foregroundStayCallbacks.push(apply);
      }),
      ...overrides,
    },
  };
}

function makeAvailableUpdateClient(overrides: Partial<AppUpdateClient> = {}): AppUpdateClient {
  return makeUpdateClient({
    checkForUpdateAsync: vi.fn(async () => ({
      isAvailable: true,
      isRollBackToEmbedded: false,
    })),
    ...overrides,
  });
}

describe("runAppUpdateCheck", () => {
  it.each(["before", "after"] as const)(
    "defers a restart if unsafe %s the draft flush",
    async (when) => {
      const safe = vi.fn(async () => true);
      if (when === "after") safe.mockResolvedValueOnce(true);
      safe.mockResolvedValueOnce(false);
      const client = makeAvailableUpdateClient();
      const { environment, backgroundCallbacks } = makeUpdateEnvironment({
        isSafeToRestartInBackground: safe,
      });
      await runAppUpdateCheck({ client, environment, deferral: createAppUpdateDeferral() });
      await backgroundCallbacks[0]!(new AbortController().signal);
      expect(client.reloadAsync).not.toHaveBeenCalled();
      expect(environment.onNextBackground).toHaveBeenLastCalledWith(expect.any(Function), false);
      const flushes = when === "before" ? 0 : 1;
      expect(environment.flushPendingWrites).toHaveBeenCalledTimes(flushes);
      await backgroundCallbacks[1]!(new AbortController().signal);
      expect(environment.flushPendingWrites).toHaveBeenCalledTimes(flushes + 1);
      expect(client.reloadAsync).toHaveBeenCalledOnce();
    },
  );

  it("requires a fresh save if the user returns and leaves again during an outbox write", async () => {
    const removed = Promise.withResolvers<void>();
    const reloaded = Promise.withResolvers<void>();
    const listeners = new Set<(state: AppStateStatus) => void>();
    vi.mocked(AppState.addEventListener).mockImplementation((_type, listener) => {
      const change = listener as (state: AppStateStatus) => void;
      listeners.add(change);
      return {
        remove: () => {
          listeners.delete(change);
          removed.resolve();
        },
      };
    });
    onTestFinished(() => {
      AppState.currentState = "active";
      vi.mocked(AppState.addEventListener).mockReset();
      flushOutbox.mockReset();
    });
    const moveTo = (state: AppStateStatus) => {
      AppState.currentState = state;
      for (const change of Array.from(listeners)) change(state);
    };
    flushOutbox.mockImplementationOnce(async () => {
      moveTo("active");
      moveTo("background");
    });
    const client = makeAvailableUpdateClient({
      reloadAsync: vi.fn(async () => reloaded.resolve()),
    });
    moveTo("background");
    await runAppUpdateCheck({ client, deferral: createAppUpdateDeferral() });
    await removed.promise;
    expect(client.reloadAsync).not.toHaveBeenCalled();
    moveTo("active");
    moveTo("background");
    await reloaded.promise;
    expect(flushOutbox).toHaveBeenCalledTimes(2);
    expect(client.reloadAsync).toHaveBeenCalledOnce();
  });

  it("flushes pending writes before restarting", async () => {
    const client = makeAvailableUpdateClient();
    const { environment } = makeUpdateEnvironment();

    await runAppUpdateCheck({
      applyMode: "immediate",
      client,
      deferral: createAppUpdateDeferral(),
      environment,
    });

    const flushOrder = vi.mocked(environment.flushPendingWrites).mock.invocationCallOrder[0]!;
    const reloadOrder = vi.mocked(client.reloadAsync).mock.invocationCallOrder[0]!;
    expect(flushOrder).toBeLessThan(reloadOrder);
  });

  it("restarts into an already-downloaded update when the user asks to install", async () => {
    const client = makeUpdateClient();
    const { environment } = makeUpdateEnvironment();
    const deferral = createAppUpdateDeferral();
    deferral.pendingInstall = true;

    await runAppUpdateCheck({ applyMode: "immediate", client, deferral, environment });

    expect(client.checkForUpdateAsync).not.toHaveBeenCalled();
    expect(client.reloadAsync).toHaveBeenCalledOnce();
  });

  it("restarts into the embedded bundle for a rollback directive", async () => {
    const client = makeUpdateClient({
      checkForUpdateAsync: vi.fn(async () => ({
        isAvailable: false,
        isRollBackToEmbedded: true,
      })),
      fetchUpdateAsync: vi.fn(async () => ({
        isNew: false,
        isRollBackToEmbedded: true,
      })),
    });
    const { environment } = makeUpdateEnvironment();

    await runAppUpdateCheck({ client, deferral: createAppUpdateDeferral(), environment });

    expect(client.fetchUpdateAsync).toHaveBeenCalledOnce();
    expect(environment.confirmInstallNow).not.toHaveBeenCalled();
    expect(client.reloadAsync).toHaveBeenCalledOnce();
  });

  it("coalesces overlapping launch and manual checks", async () => {
    let resolveCheck!: (result: {
      readonly isAvailable: boolean;
      readonly isRollBackToEmbedded: boolean;
    }) => void;
    const checkResult = new Promise<{
      readonly isAvailable: boolean;
      readonly isRollBackToEmbedded: boolean;
    }>((resolve) => {
      resolveCheck = resolve;
    });
    const client = makeUpdateClient({
      checkForUpdateAsync: vi.fn(() => checkResult),
    });
    const manualStates: AppUpdateCheckState[] = [];

    const launchCheck = runAppUpdateCheck({ client });
    const manualCheck = runAppUpdateCheck({
      client,
      onStateChange: (state) => manualStates.push(state),
    });

    expect(client.checkForUpdateAsync).toHaveBeenCalledOnce();
    expect(manualStates).toEqual(["checking"]);

    resolveCheck({
      isAvailable: false,
      isRollBackToEmbedded: false,
    });
    await Promise.all([launchCheck, manualCheck]);

    expect(manualStates).toEqual(["checking", "current"]);

    await runAppUpdateCheck({ client });
    expect(client.checkForUpdateAsync).toHaveBeenCalledTimes(2);
  });
});

describe("installAppUpdateChecks", () => {
  it("checks once at launch and stops listening for foregrounds when disposed", () => {
    const remove = vi.fn();
    vi.mocked(AppState.addEventListener).mockReturnValueOnce({ remove });
    const client = makeUpdateClient();

    const dispose = installAppUpdateChecks(client);
    expect(client.checkForUpdateAsync).toHaveBeenCalledOnce();
    dispose();

    expect(remove).toHaveBeenCalledOnce();
  });
});
