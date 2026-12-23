import { startSpeechSynthesis } from "@t3tools/client-runtime/voice-input";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  EnvironmentId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import * as Speech from "expo-speech";
import { AppState, Platform } from "react-native";
import { createAudioPlayer, setAudioModeAsync, type AudioStatus } from "expo-audio";
import { File } from "expo-file-system";
import { acquireAudioSession, releaseAudioSession } from "../../lib/audioSession";
import { runSpeech } from "../voice-input/voiceDestination";
import { readAloudController } from "./playback";

vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return "active";
    },
    addEventListener: () => ({ remove() {} }),
  },
  Platform: {
    get OS() {
      return "ios";
    },
  },
}));
vi.mock("expo-speech", () => ({
  getAvailableVoicesAsync: vi.fn(async () => []),
  speak: vi.fn(),
  resume: vi.fn(async () => {}),
  pause: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
}));
vi.mock("expo-audio", () => ({
  AudioModule: { setAudioSessionOwner: vi.fn() },
  setAudioModeAsync: vi.fn(async () => {}),
  setIsAudioActiveAsync: vi.fn(async () => {}),
  createAudioPlayer: vi.fn(),
}));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "file:///cache" },
  File: Object.assign(vi.fn(), {
    downloadFileAsync: vi.fn(async () => ({
      uri: "file:///cache/speech.mp3",
      exists: true,
      delete: vi.fn(),
    })),
  }),
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid" }));
vi.mock("../../state/atom-registry", async () => {
  const Option = await import("effect/Option");
  return { appAtomRegistry: { get: () => Option.some({ environmentId: "host" }) } };
});
vi.mock("../../state/preferences", () => ({ mobilePreferencesAtom: {} }));
vi.mock("../../state/session", () => ({
  environmentSession: { preparedConnectionValueAtom: () => null },
}));
vi.mock("@t3tools/client-runtime/voice-input", () => ({
  startSpeechSynthesis: vi.fn(() => ({ kind: "audio" })),
  getSpeechSynthesisTimings: vi.fn(() => ({ kind: "timings" })),
  getSpeechSynthesisModels: vi.fn((_prepared: unknown, provider: string) => ({
    kind: "catalog",
    provider,
  })),
}));
vi.mock("../voice-input/voiceDestination", async () => {
  const { EMPTY_SPEECH_SYNTHESIS_CATALOG } = await import("@t3tools/contracts");
  return {
    runSpeech: vi.fn(async (operation: { kind: string; provider?: string }) =>
      operation.kind === "catalog"
        ? {
            ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
            defaultModel: "server-model",
            speedAppliedByProvider: operation.provider !== "openrouter",
          }
        : operation.kind === "timings"
          ? { words: [], done: true }
          : { url: "https://host.test/api/voice/synthesis/audio?token=stream", token: "stream" },
    ),
  };
});

it("falls back from a removed system voice and completes playback", async () => {
  vi.mocked(Speech.getAvailableVoicesAsync).mockResolvedValue([]);
  vi.mocked(Speech.speak).mockImplementation((_text, options) => options?.onDone?.());
  try {
    await readAloudController.start("system", "reply", {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "system",
      voice: "removed-voice",
    });
    expect(Speech.speak).toHaveBeenLastCalledWith(
      "reply.",
      expect.not.objectContaining({ voice: "removed-voice" }),
    );
    expect(readAloudController.getSnapshot().status).toBe("idle");
  } finally {
    readAloudController.stop();
  }
});

it.each([
  ["ios", 1 + 0.5 / 3],
  ["android", 1.5],
] as const)("plays the system voice at the chosen speed on %s", async (os, rate) => {
  using _os = vi.spyOn(Platform, "OS", "get").mockReturnValue(os);
  vi.mocked(Speech.getAvailableVoicesAsync).mockResolvedValue([]);
  vi.mocked(Speech.speak).mockImplementation((_text, options) => options?.onDone?.());
  try {
    await readAloudController.start(`speed-${os}`, "reply", {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "system",
      speed: 1.5,
    });
    expect(Speech.speak).toHaveBeenLastCalledWith(
      "reply.",
      expect.objectContaining({ rate: expect.closeTo(rate, 4) }),
    );
  } finally {
    readAloudController.stop();
  }
});

it.each(["ios", "android"] as const)("syncs system controls on %s", async (os) => {
  using _os = vi.spyOn(Platform, "OS", "get").mockReturnValue(os);
  vi.mocked(File.downloadFileAsync).mockClear();
  const started = Promise.withResolvers<void>();
  const playing = Promise.withResolvers<void>();
  const unsubscribe = readAloudController.subscribe(() => {
    if (readAloudController.getSnapshot().status === "playing") playing.resolve();
  });
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    readAloudController.stop();
    unsubscribe();
  });
  const player = {
    play: vi.fn(() => started.resolve()),
    pause: vi.fn(),
    release: vi.fn(),
    setPlaybackRate: vi.fn(),
    setActiveForLockScreen: vi.fn(),
    addListener:
      vi.fn<(_event: string, listener: (status: Partial<AudioStatus>) => void) => void>(),
  };
  vi.mocked(createAudioPlayer).mockReturnValue(
    player as unknown as ReturnType<typeof createAudioPlayer>,
  );
  const run = readAloudController.start("cloud", "reply", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "openrouter",
    speed: 1.25,
    environmentId: EnvironmentId.make("host"),
    backgroundPlayback: true,
  });
  await started.promise;
  await playing.promise;
  expect(player.setPlaybackRate).toHaveBeenCalledWith(1.25);
  // Audio the provider did not speed up follows a new speed through the player rate alone.
  await readAloudController.setSpeed(1.5);
  expect(player.setPlaybackRate).toHaveBeenLastCalledWith(1.5);
  // AVPlayer plays a stream of unknown length only at 1×, so iOS plays the downloaded speech.
  expect(createAudioPlayer).toHaveBeenLastCalledWith(
    os === "ios"
      ? "file:///cache/speech.mp3"
      : "https://host.test/api/voice/synthesis/audio?token=stream",
    expect.anything(),
  );
  expect(File.downloadFileAsync).toHaveBeenCalledTimes(os === "ios" ? 1 : 0);
  expect(startSpeechSynthesis).toHaveBeenLastCalledWith(
    expect.anything(),
    "openrouter",
    expect.objectContaining({ model: "server-model", speed: 1.25 }),
  );
  const statusChanged = player.addListener.mock.calls[0]![1];
  const pausedStatus = {
    currentTime: 1,
    duration: os === "android" ? 0 : 10,
    playbackState: "ready",
    playing: false,
    isLoaded: true,
    isBuffering: false,
    timeControlStatus: "paused",
  };
  statusChanged({
    ...pausedStatus,
    playbackState: "buffering",
    isBuffering: true,
    timeControlStatus: "waiting",
  });
  expect(readAloudController.getSnapshot().status).toBe("playing");
  statusChanged({
    ...pausedStatus,
    currentTime: pausedStatus.duration,
    playbackState: "ended",
  });
  expect(readAloudController.getSnapshot().status).toBe("playing");
  statusChanged(pausedStatus);
  expect(readAloudController.getSnapshot().status).toBe("paused");
  expect(player.setActiveForLockScreen).toHaveBeenLastCalledWith(true, expect.anything());
  const pausedRecorder = acquireAudioSession("recording");
  try {
    expect(player.setActiveForLockScreen).toHaveBeenLastCalledWith(false);
  } finally {
    await releaseAudioSession(pausedRecorder);
  }
  await readAloudController.resume();
  statusChanged(pausedStatus);
  const resumed = Promise.withResolvers<void>();
  const unsubscribeResume = readAloudController.subscribe(() => {
    if (readAloudController.getSnapshot().status === "playing") resumed.resolve();
  });
  cleanup.defer(unsubscribeResume);
  statusChanged({ playing: true, isLoaded: true });
  await resumed.promise;
  const recorder = acquireAudioSession("recording");
  try {
    expect(player.setActiveForLockScreen).toHaveBeenLastCalledWith(false);
  } finally {
    readAloudController.stop();
    await run;
    await releaseAudioSession(recorder);
    unsubscribe();
  }
});

it("keeps a reply resumable when recording takes focus while playback activates", async () => {
  // Android changes the rate of a stream; an iOS stream reads again instead.
  using _os = vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
  const activating = Promise.withResolvers<void>();
  const activated = Promise.withResolvers<void>();
  vi.mocked(setAudioModeAsync).mockImplementationOnce(async () => {
    activating.resolve();
    await activated.promise;
  });
  const player = {
    play: vi.fn(),
    pause: vi.fn(),
    release: vi.fn(),
    setPlaybackRate: vi.fn(),
    setActiveForLockScreen: vi.fn(),
    addListener: vi.fn(),
  };
  vi.mocked(createAudioPlayer).mockReturnValue(
    player as unknown as ReturnType<typeof createAudioPlayer>,
  );
  const settled = Promise.withResolvers<string>();
  const unsubscribe = readAloudController.subscribe(() => {
    const { status } = readAloudController.getSnapshot();
    if (status === "playing" || status === "error") settled.resolve(status);
  });
  void readAloudController.start("cloud", "reply", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "xai",
    speed: 1.25,
    environmentId: EnvironmentId.make("host"),
  });
  await activating.promise;
  const recorder = acquireAudioSession("recording");
  try {
    expect(readAloudController.getSnapshot().status).toBe("paused");
    activated.resolve();
    await readAloudController.resume();
    expect(await settled.promise).toBe("playing");
    // The provider made this audio at 1.25×, so 1.5× plays it 1.2 times as fast.
    expect(player.setPlaybackRate).not.toHaveBeenCalled();
    await readAloudController.setSpeed(1.5);
    expect(player.setPlaybackRate).toHaveBeenLastCalledWith(1.2);
  } finally {
    unsubscribe();
    readAloudController.stop();
    await releaseAudioSession(recorder);
  }
});

it("cancels Android default speech while the native engine initializes", async () => {
  using _os = vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
  const loading = Promise.withResolvers<void>();
  const initialized = Promise.withResolvers<Speech.Voice[]>();
  vi.mocked(Speech.getAvailableVoicesAsync).mockClear();
  vi.mocked(Speech.getAvailableVoicesAsync).mockImplementationOnce(() => {
    loading.resolve();
    return initialized.promise;
  });
  vi.mocked(Speech.speak).mockClear();
  const run = readAloudController.start("android", "reply", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
    voice: "",
  });
  expect(Speech.getAvailableVoicesAsync).toHaveBeenCalled();
  await loading.promise;
  readAloudController.stop();
  initialized.resolve([]);
  await run;
  expect(Speech.speak).not.toHaveBeenCalled();
});

it.each(["system", "xai"] as const)(
  "keeps %s silent when backgrounded during activation",
  async (provider) => {
    using state = vi.spyOn(AppState, "currentState", "get").mockReturnValue("active");
    const activating = Promise.withResolvers<void>();
    const activated = Promise.withResolvers<void>();
    vi.mocked(setAudioModeAsync).mockImplementationOnce(async () => {
      activating.resolve();
      await activated.promise;
    });
    const play = vi.fn();
    vi.mocked(Speech.speak).mockClear();
    const player = {
      play,
      pause: vi.fn(),
      release: vi.fn(),
      addListener: vi.fn(),
      setActiveForLockScreen: vi.fn(),
    };
    vi.mocked(createAudioPlayer).mockReturnValue(
      player as unknown as ReturnType<typeof createAudioPlayer>,
    );
    const paused = Promise.withResolvers<void>();
    const unsubscribe = readAloudController.subscribe(() => {
      if (["paused", "playing"].includes(readAloudController.getSnapshot().status))
        paused.resolve();
    });
    const run = readAloudController.start("activation", "reply", {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider,
      environmentId: EnvironmentId.make("host"),
      backgroundPlayback: false,
    });
    try {
      await activating.promise;
      state.mockReturnValue("background");
      activated.resolve();
      await paused.promise;
      expect(play).not.toHaveBeenCalled();
      expect(Speech.speak).not.toHaveBeenCalled();
    } finally {
      readAloudController.stop();
      await run;
      unsubscribe();
    }
  },
);

it("reads an iOS stream again from the current word at a new speed", async () => {
  const player = {
    play: vi.fn(),
    pause: vi.fn(),
    release: vi.fn(),
    setPlaybackRate: vi.fn(),
    setActiveForLockScreen: vi.fn(),
    addListener: vi.fn(),
  };
  vi.mocked(createAudioPlayer).mockReturnValue(
    player as unknown as ReturnType<typeof createAudioPlayer>,
  );
  const playing = Promise.withResolvers<void>();
  const unsubscribe = readAloudController.subscribe(() => {
    if (readAloudController.getSnapshot().status === "playing") playing.resolve();
  });
  const restarted = Promise.withResolvers<unknown>();
  try {
    const run = readAloudController.start("stream", "reply", {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "xai",
      speed: 1.25,
      environmentId: EnvironmentId.make("host"),
    });
    await playing.promise;
    vi.mocked(startSpeechSynthesis).mockImplementationOnce((_prepared, _provider, request) => {
      restarted.resolve(request);
      return { kind: "audio" } as unknown as ReturnType<typeof startSpeechSynthesis>;
    });
    void readAloudController.setSpeed(1.5);
    expect(await restarted.promise).toMatchObject({ speed: 1.5 });
    expect(player.setPlaybackRate).not.toHaveBeenCalled();
    readAloudController.stop();
    await run;
  } finally {
    unsubscribe();
    readAloudController.stop();
  }
});

it("starts an iOS reading on the playlist and goes on with the downloaded file", async () => {
  vi.useFakeTimers();
  vi.mocked(File.downloadFileAsync).mockClear();
  // Word timings and loudness are best effort: the reading must not depend on them.
  vi.mocked(runSpeech).mockImplementation((async (operation: { kind: string }) => {
    if (operation.kind === "catalog") return EMPTY_SPEECH_SYNTHESIS_CATALOG;
    if (operation.kind === "timings") throw new Error("offline");
    return {
      url: "https://host.test/audio",
      playlistUrl: "https://host.test/playlist",
      token: "stream",
    };
  }) as never);
  const downloaded = Promise.withResolvers<File>();
  vi.mocked(File.downloadFileAsync).mockReturnValueOnce(downloaded.promise as never);
  const makePlayer = (currentTime: number) => ({
    currentTime,
    duration: 3,
    isLoaded: true,
    paused: false,
    playing: true,
    play: vi.fn(),
    pause: vi.fn(),
    release: vi.fn(),
    replace: vi.fn(),
    seekTo: vi.fn(async () => {}),
    setPlaybackRate: vi.fn(),
    setActiveForLockScreen: vi.fn(),
    addListener:
      vi.fn<(_event: string, listener: (status: Partial<AudioStatus>) => void) => void>(),
  });
  const playlist = makePlayer(1.5);
  const file = makePlayer(0);
  vi.mocked(createAudioPlayer).mockImplementation(
    (source) =>
      (source === "https://host.test/playlist" ? playlist : file) as unknown as ReturnType<
        typeof createAudioPlayer
      >,
  );
  try {
    const run = readAloudController.start("playlist", "reply", {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "local",
      speed: 1.25,
      environmentId: EnvironmentId.make("host"),
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(playlist.setPlaybackRate).toHaveBeenCalledWith(1.25);
    expect(playlist.play).toHaveBeenCalled();
    downloaded.resolve({ uri: "file:///cache/speech.mp3", exists: true, delete: vi.fn() } as never);
    await vi.advanceTimersByTimeAsync(500);
    expect(file.setPlaybackRate).toHaveBeenCalledWith(1.25);
    expect(file.seekTo).toHaveBeenCalledWith(1.5, 0, 0);
    expect(file.play).toHaveBeenCalledOnce();
    expect(playlist.release).toHaveBeenCalled();
    expect(playlist.setActiveForLockScreen).toHaveBeenLastCalledWith(false);
    // The file has the speech's length, so the lock screen shows it and can seek.
    expect(file.setActiveForLockScreen).toHaveBeenLastCalledWith(true, expect.anything());
    file.addListener.mock.calls[0]![1]({ didJustFinish: true });
    await run;
    expect(readAloudController.getSnapshot().status).toBe("idle");
  } finally {
    readAloudController.stop();
    vi.useRealTimers();
  }
});
