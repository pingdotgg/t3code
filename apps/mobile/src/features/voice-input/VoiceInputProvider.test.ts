import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: { addEventListener: () => ({ remove() {} }) },
}));
vi.mock("react-native-reanimated", () => ({ makeMutable: () => ({ set() {} }) }));
vi.mock("expo-file-system", () => ({
  File: class {
    delete() {}
  },
}));
vi.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: async () => {},
  deactivateKeepAwake: async () => {},
}));
vi.mock("expo-audio", () => ({
  AudioModule: { AudioRecorder: vi.fn() },
  RecordingPresets: { HIGH_QUALITY: { ios: {}, android: {} } },
  requestRecordingPermissionsAsync: async () => ({ granted: true }),
  setAudioModeAsync: vi.fn(async () => {}),
  setIsAudioActiveAsync: async () => {},
}));
vi.mock("../../native/voiceRecorder", () => ({ createVoiceRecorder: vi.fn() }));
vi.mock("../../native/voiceTranscription", () => ({ getLocalVoiceTranscriber: async () => null }));
vi.mock("../../state/preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.initial()) };
});
vi.mock("./voiceDestination", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    voiceGrantAtom: Atom.make(null),
    voiceGrantLoadedAtom: Atom.make(true),
    voiceRouteAtom: Atom.make(null),
  };
});
vi.mock("../../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentCatalog: { catalogValueAtom: Atom.make({ isReady: true }) } };
});
vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  const presentation = Atom.make(null);
  return { environmentPresentations: { presentationAtom: () => presentation } };
});

import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { VoiceTranscriber } from "@t3tools/client-runtime/voice-input";
import { AudioModule, setAudioModeAsync } from "expo-audio";
import { describe } from "vite-plus/test";
import { environmentCatalog } from "../../connection/catalog";
import type { MicrophoneEntry } from "../../lib/microphonePriority";
import { createVoiceRecorder } from "../../native/voiceRecorder";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import {
  VOICE_ROUTE_CONNECTING_WAIT_MS,
  VOICE_ROUTE_READY_WAIT_MS,
  localVoiceTranscriberAtom,
  voiceInputAtom,
} from "./VoiceInputProvider";
import { voiceGrantAtom, voiceGrantLoadedAtom, voiceRouteAtom } from "./voiceDestination";
import { createVoiceInputTarget } from "./voiceInputSession";

it("uses the loaded microphone order when recording starts before preferences hydrate", async () => {
  const registry = AtomRegistry.make();
  const preferences = mobilePreferencesAtom as Atom.Writable<
    AsyncResult.AsyncResult<{ microphones: ReadonlyArray<MicrophoneEntry> }>,
    AsyncResult.AsyncResult<{ microphones: ReadonlyArray<MicrophoneEntry> }>
  >;
  // Startup either subscribes to pending preferences or activates audio before they load.
  const startup = Promise.withResolvers<void>();
  vi.mocked(setAudioModeAsync).mockImplementation(async () => startup.resolve());
  const setInput = vi.fn();
  vi.mocked(createVoiceRecorder, { partial: true }).mockReturnValue({
    uri: "file:///voice.m4a",
    prepareToRecordAsync: async () => {},
    record() {},
    stop: async () => {},
    getStatus: () => ({
      canRecord: true,
      isRecording: false,
      durationMillis: 0,
      fileSize: 0,
      mediaServicesDidReset: false,
      url: null,
    }),
    addListener: () => ({ remove() {} }),
    getAvailableInputs: () => [{ uid: "iphone", name: "iPhone", type: "MicrophoneBuiltIn" }],
    setInput,
    release() {},
  });
  registry.set(localVoiceTranscriberAtom, {
    prepare: async () => ({ locale: "en-US", transcribe: async () => "" }),
  });
  const { session } = registry.get(voiceInputAtom);
  const subscribe = registry.subscribe.bind(registry);
  using _subscribe = vi
    .spyOn(registry, "subscribe")
    .mockImplementation((atom, listener, options) => {
      if (atom === preferences) startup.resolve();
      return subscribe(atom, listener, options);
    });
  try {
    const start = session.start(
      createVoiceInputTarget("draft", () => "", vi.fn(), { start: 0, end: 0 }),
    );
    await startup.promise;
    registry.set(
      preferences,
      AsyncResult.success({
        microphones: [
          { kind: "builtIn" },
          { kind: "wired" },
          { kind: "bluetooth" },
          { kind: "carPlay" },
        ],
      }),
    );
    await start;
    expect(setAudioModeAsync).toHaveBeenCalledWith(
      expect.objectContaining({ allowsRecording: true, allowBluetoothRecording: false }),
    );
    expect(setInput).toHaveBeenCalledWith("iphone");
  } finally {
    await session.controller.cancel();
    registry.dispose();
  }
});

describe("a chosen environment", () => {
  type Writable<A> = Atom.Writable<A, A>;
  const grantAtom = voiceGrantAtom as unknown as Writable<unknown>;
  const grantLoadedAtom = voiceGrantLoadedAtom as unknown as Writable<boolean>;
  const routeAtom = voiceRouteAtom as unknown as Writable<{
    transcriber: VoiceTranscriber | null;
  } | null>;
  const catalogAtom = environmentCatalog.catalogValueAtom as unknown as Writable<{
    isReady: boolean;
  }>;
  const presentationAtom = environmentPresentations.presentationAtom(
    "studio" as never,
  ) as unknown as Writable<unknown>;
  const grant = { id: "grant", destination: { kind: "environment", environmentId: "studio" } };
  const environment = (phase: EnvironmentConnectionPhase) => ({
    entry: { target: { label: "Studio Mac" } },
    connection: { phase },
  });

  function setup(input: {
    readonly grantLoaded?: boolean;
    readonly phase?: EnvironmentConnectionPhase | null;
    readonly catalogReady?: boolean;
    readonly preferencesLoaded?: boolean;
  }) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const registry = AtomRegistry.make();
    // An environment records with the plain recorder, not the on-device one.
    vi.mocked(AudioModule.AudioRecorder).mockImplementation(function () {
      return {
        uri: "file:///voice.m4a",
        prepareToRecordAsync: async () => {},
        record() {},
        stop: async () => {},
        getStatus: () => ({ isRecording: false, durationMillis: 0 }),
        addListener: () => ({ remove() {} }),
        getAvailableInputs: () => [],
        setInput() {},
        release() {},
      };
    } as never);
    registry.set(
      mobilePreferencesAtom as Atom.Writable<unknown, unknown>,
      input.preferencesLoaded === false
        ? AsyncResult.initial()
        : AsyncResult.success({ microphones: [] }),
    );
    const loaded = input.grantLoaded ?? true;
    registry.set(grantLoadedAtom, loaded);
    registry.set(grantAtom, loaded ? grant : null);
    registry.set(routeAtom, loaded ? { transcriber: null } : null);
    registry.set(catalogAtom, { isReady: input.catalogReady ?? true });
    registry.set(presentationAtom, input.phase ? environment(input.phase) : null);
    // The on-device engine must never be used while an environment is chosen (D1).
    const devicePrepare = vi.fn(async () => ({ locale: "en-US", transcribe: async () => "" }));
    registry.set(localVoiceTranscriberAtom, { prepare: devicePrepare });
    const environmentPrepare = vi.fn(async () => ({
      locale: "en-US",
      transcribe: async () => "",
    }));
    const { session } = registry.get(voiceInputAtom);
    const start = session.start(
      createVoiceInputTarget("draft", () => "", vi.fn(), { start: 0, end: 0 }),
    );
    return {
      registry,
      session,
      start,
      devicePrepare,
      environmentPrepare,
      connect: () => registry.set(routeAtom, { transcriber: { prepare: environmentPrepare } }),
      state: () => session.getSnapshot().state,
      async [Symbol.asyncDispose]() {
        session.controller.cancel();
        await start;
        registry.dispose();
        vi.useRealTimers();
      },
    };
  }

  it("keeps a tap made before the saved choice loads, and uses that choice", async () => {
    await using voice = setup({ grantLoaded: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(voice.state().phase).toBe("preparing");

    voice.registry.set(grantAtom, grant);
    voice.connect();
    voice.registry.set(grantLoadedAtom, true);
    await voice.start;

    expect(voice.state()).toMatchObject({ phase: "recording", error: null });
    expect(voice.environmentPrepare).toHaveBeenCalledOnce();
    expect(voice.devicePrepare).not.toHaveBeenCalled();
  });

  it("waits for an environment that is still connecting", async () => {
    await using voice = setup({ phase: "reconnecting" });
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_CONNECTING_WAIT_MS - 1);
    expect(voice.state()).toMatchObject({ phase: "preparing", error: null });

    voice.registry.set(presentationAtom, environment("connected"));
    voice.connect();
    await voice.start;

    expect(voice.state()).toMatchObject({ phase: "recording", error: null });
    expect(voice.devicePrepare).not.toHaveBeenCalled();
  });

  it("gives an environment that connects late its full time to get ready", async () => {
    await using voice = setup({ phase: "connecting" });
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_CONNECTING_WAIT_MS - 1_000);
    voice.registry.set(presentationAtom, environment("connected"));
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_READY_WAIT_MS - 1);
    expect(voice.state()).toMatchObject({ phase: "preparing", error: null });

    voice.connect();
    await voice.start;

    expect(voice.state()).toMatchObject({ phase: "recording", error: null });
  });

  it("follows the saved choice when it moves to another environment mid-wait", async () => {
    await using voice = setup({ phase: "connecting" });
    await vi.advanceTimersByTimeAsync(1_000);

    voice.registry.set(grantAtom, { ...grant, id: "other" });
    voice.connect();
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_CONNECTING_WAIT_MS);
    await voice.start;

    expect(voice.state()).toMatchObject({ phase: "recording", error: null });
    expect(voice.environmentPrepare).toHaveBeenCalledOnce();
  });

  it("follows the saved choice when it moves to this device mid-wait", async () => {
    await using voice = setup({ phase: "connecting" });
    await vi.advanceTimersByTimeAsync(1_000);

    voice.registry.set(grantAtom, null);
    voice.registry.set(routeAtom, null);
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_CONNECTING_WAIT_MS);
    await voice.start;

    expect(voice.state()).toMatchObject({ phase: "recording", error: null });
    expect(voice.devicePrepare).toHaveBeenCalledOnce();
  });

  it("cancels a tap that chose this device when an environment is picked before it starts", async () => {
    await using voice = setup({ grantLoaded: false, preferencesLoaded: false });
    voice.registry.set(grantLoadedAtom, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(voice.state().phase).toBe("preparing");

    voice.registry.set(grantAtom, grant);
    voice.connect();
    await voice.start;

    expect(voice.state()).toMatchObject({ phase: "idle", error: null });
    expect(voice.devicePrepare).not.toHaveBeenCalled();
    expect(voice.environmentPrepare).not.toHaveBeenCalled();
  });

  it("says the environment isn't connected once the wait runs out", async () => {
    await using voice = setup({ phase: "connecting" });
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_CONNECTING_WAIT_MS);
    await voice.start;

    expect(voice.state()).toMatchObject({
      phase: "error",
      error: "Studio Mac isn't connected. See Settings → Voice.",
    });
    expect(voice.devicePrepare).not.toHaveBeenCalled();
  });

  it("says so at once when the environment is offline", async () => {
    await using voice = setup({ phase: "offline" });
    await voice.start;

    expect(voice.state().error).toBe("Studio Mac isn't connected. See Settings → Voice.");
  });

  it("says a connected environment can't transcribe only after giving it time to get ready", async () => {
    await using voice = setup({ phase: "connected" });
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_READY_WAIT_MS - 1);
    expect(voice.state()).toMatchObject({ phase: "preparing", error: null });

    await vi.advanceTimersByTimeAsync(1);
    await voice.start;

    expect(voice.state().error).toBe(
      "Studio Mac can't transcribe right now. See Settings → Voice.",
    );
  });

  it("waits for saved environments to load before saying the choice is no longer paired", async () => {
    await using voice = setup({ phase: null, catalogReady: false });
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_CONNECTING_WAIT_MS);
    expect(voice.state()).toMatchObject({ phase: "preparing", error: null });

    voice.registry.set(catalogAtom, { isReady: true });
    await voice.start;

    expect(voice.state().error).toBe(
      "Your voice environment is no longer paired. See Settings → Voice.",
    );
  });

  it("cancels a recording whose environment changes under it", async () => {
    await using voice = setup({ phase: "connected" });
    voice.connect();
    await voice.start;
    expect(voice.state().phase).toBe("recording");

    voice.registry.set(routeAtom, { transcriber: null });
    await vi.advanceTimersByTimeAsync(0);

    expect(voice.state()).toMatchObject({ phase: "idle", error: null });
  });
});
