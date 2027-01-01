import { AppState, type AppStateStatus } from "react-native";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createAppUpdateDeferral,
  installAppUpdateChecks,
  runAppUpdateCheck,
  type AppUpdateCheckState,
  type AppUpdateClient,
  type AppUpdateEnvironment,
} from "./app-updates";
import { appAtomRegistry } from "../../state/atom-registry";
import { voiceInputAtom } from "../voice-input/VoiceInputProvider";
import { createVoiceInputTarget } from "../voice-input/voiceInputSession";

const voice = vi.hoisted(() => ({
  finish: undefined as ((transcript: string) => void) | undefined,
  fail: undefined as ((error: Error) => void) | undefined,
}));

vi.mock("../../native/voiceTranscription", () => ({ getLocalVoiceTranscriber: vi.fn() }));
vi.mock("../../native/voiceRecorder", () => ({ createVoiceRecorder: vi.fn() }));
vi.mock("../../state/preferences", async () => {
  const Atom = await import("effect/reactivity/Atom");
  const AsyncResult = await import("effect/reactivity/AsyncResult");
  return {
    mobilePreferencesAtom: Atom.make(AsyncResult.success({})),
    saveMobilePreferences: {},
  };
});
vi.mock("../voice-input/voiceDestination", async () => {
  const Atom = await import("effect/reactivity/Atom");
  return {
    cloudVoiceKeysAtom: vi.fn(),
    disconnectedVoiceDestinationAtom: Atom.make(null),
    voiceGrantAtom: Atom.make(null),
    voiceSpeechStatusAtom: vi.fn(),
    voiceRouteAtom: Atom.make({
      transcriber: {
        prepare: async () => ({
          locale: "en-US",
          transcribe: () =>
            new Promise<string>((resolve, reject) => {
              voice.finish = resolve;
              voice.fail = reject;
            }),
        }),
      },
    }),
  };
});
vi.mock("../showcase/nativeShowcaseScene", () => ({ getNativeShowcaseScene: () => null }));
vi.mock("../../lib/audioSession", () => ({
  acquireAudioSession: () => ({}),
  activateAudioSession: async () => true,
  releaseAudioSession: async () => {},
}));
vi.mock("expo-audio", () => ({
  AudioModule: {
    AudioRecorder: class {
      uri = "file:///voice.m4a";
      addListener = () => ({ remove: () => {} });
      prepareToRecordAsync = async () => {};
      record = () => {};
      stop = async () => {};
      release = () => {};
      getStatus = () => ({ isRecording: false, durationMillis: 0 });
      getAvailableInputs = () => [];
    },
  },
  RecordingPresets: { HIGH_QUALITY: {} },
  requestRecordingPermissionsAsync: async () => ({ granted: true, canAskAgain: true }),
}));
vi.mock("expo-file-system", () => ({
  File: class {
    delete() {}
  },
}));
vi.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: async () => {},
  deactivateKeepAwake: async () => {},
}));
vi.mock("react-native-reanimated", () => ({
  makeMutable: (value: unknown) => ({ value, set: () => {} }),
}));
vi.mock("../../state/use-composer-drafts", () => ({ flushComposerDrafts: async () => {} }));
vi.mock("../../state/thread-outbox", () => ({ flushThreadOutbox: async () => {} }));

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
  Platform: { OS: "ios" },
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
      hasUnsavedDictation: vi.fn(async () => false),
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

  it("holds a rollback until dictation is saved", async () => {
    const rollback = { isAvailable: false, isNew: false, isRollBackToEmbedded: true };
    const client = makeUpdateClient({
      checkForUpdateAsync: vi.fn(async () => rollback),
      fetchUpdateAsync: vi.fn(async () => rollback),
    });
    const { backgroundCallbacks, environment } = makeUpdateEnvironment({
      hasUnsavedDictation: vi.fn(async () => false).mockResolvedValueOnce(true),
    });

    await runAppUpdateCheck({ client, deferral: createAppUpdateDeferral(), environment });
    expect(client.reloadAsync).not.toHaveBeenCalled();

    backgroundCallbacks[0]!();
    await vi.waitFor(() => expect(client.reloadAsync).toHaveBeenCalledOnce());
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

describe("a downloaded update and dictation", () => {
  it.each([
    { name: "while transcribing", failFirst: false },
    { name: "with a failed recording kept for Retry", failFirst: true },
  ])("keeps the transcript when the app is left $name", async ({ failFirst }) => {
    voice.finish = undefined;
    const listeners = new Set<(state: AppStateStatus) => void>();
    vi.mocked(AppState.addEventListener).mockImplementation((_type, listener) => {
      listeners.add(listener as (state: AppStateStatus) => void);
      return { remove: () => listeners.delete(listener as (state: AppStateStatus) => void) };
    });
    const moveTo = async (state: AppStateStatus) => {
      AppState.currentState = state;
      for (const listener of Array.from(listeners)) listener(state);
      await vi.dynamicImportSettled();
    };
    let draft = "Check";
    const draftsAtReload: string[] = [];
    const client = makeAvailableUpdateClient({
      reloadAsync: vi.fn(async () => {
        draftsAtReload.push(draft);
      }),
    });
    await runAppUpdateCheck({ client, deferral: createAppUpdateDeferral() });

    const { session } = appAtomRegistry.get(voiceInputAtom);
    await session.start(
      createVoiceInputTarget(
        "thread",
        () => draft,
        (text) => (draft = text),
        { start: 5, end: 5 },
      ),
    );
    let stopped = session.controller.stop();
    await vi.waitFor(() => expect(voice.finish).toBeDefined());
    if (failFirst) {
      voice.fail!(new Error("offline"));
      await stopped;
    }

    await moveTo("background");
    if (failFirst) {
      await moveTo("active");
      voice.finish = undefined;
      stopped = session.retry();
      await vi.waitFor(() => expect(voice.finish).toBeDefined());
    }
    voice.finish!("the schedule");
    await stopped;
    await moveTo("active");
    await moveTo("background");

    await vi.waitFor(() => expect(client.reloadAsync).toHaveBeenCalled());
    expect(draftsAtReload).toEqual(["Check the schedule"]);
  });
});
