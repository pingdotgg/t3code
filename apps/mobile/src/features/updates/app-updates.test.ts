import { AppState } from "react-native";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createAppUpdateDeferral,
  installAppUpdateChecks,
  runAppUpdateCheck,
  type AppUpdateCheckState,
  type AppUpdateClient,
  type AppUpdateEnvironment,
} from "./app-updates";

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

function makeUpdateEnvironment(overrides: Partial<AppUpdateEnvironment> = {}): {
  readonly backgroundCallbacks: Array<() => void>;
  readonly environment: AppUpdateEnvironment;
  readonly foregroundStayCallbacks: Array<() => void>;
} {
  const backgroundCallbacks: Array<() => void> = [];
  const foregroundStayCallbacks: Array<() => void> = [];
  return {
    backgroundCallbacks,
    foregroundStayCallbacks,
    environment: {
      confirmInstallNow: vi.fn(async () => true),
      flushPendingWrites: vi.fn(async () => {}),
      isSafeToRestartInBackground: vi.fn(async () => true),
      onNextBackground: vi.fn((apply: () => void, _includeCurrent: boolean) => {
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

  it("waits for native startup, skips when no action is needed, and hands off when an update is available", () => {
    const baseContext = {
      isStartupProcedureRunning: false,
      isUpdateAvailable: false,
      isUpdatePending: false,
      isChecking: false,
      isDownloading: false,
      isRestarting: false,
      restartCount: 0,
      sequenceNumber: 1,
      downloadProgress: 0,
    };
    const runInFlight = (finishedPatch: Partial<NonNullable<AppUpdateClient["latestContext"]>>) => {
      let emit!: Parameters<NonNullable<AppUpdateClient["addUpdatesStateChangeListener"]>>[0];
      const remove = vi.fn();
      const client = makeUpdateClient({
        latestContext: { ...baseContext, isStartupProcedureRunning: true },
        addUpdatesStateChangeListener: (listener) => {
          emit = listener;
          return { remove };
        },
      });
      const dispose = installAppUpdateChecks(client, createAppUpdateDeferral());
      emit({ context: { ...baseContext, isStartupProcedureRunning: true, isChecking: true } });
      expect(client.checkForUpdateAsync).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      emit({ context: { ...baseContext, ...finishedPatch } });
      dispose();
      return { client, remove };
    };

    const noAction = runInFlight({ lastCheckForUpdateTime: new Date(1) });
    expect(noAction.client.checkForUpdateAsync).not.toHaveBeenCalled();
    expect(noAction.remove).toHaveBeenCalledOnce();

    const available = runInFlight({
      lastCheckForUpdateTime: new Date(2),
      isUpdateAvailable: true,
      isUpdatePending: true,
    });
    expect(available.client.checkForUpdateAsync).toHaveBeenCalledOnce();
    expect(available.remove).toHaveBeenCalledOnce();
  });
});
