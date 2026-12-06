import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { VoiceInputController, VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import { resetVoiceInputGlobalsForTests } from "../../../../packages/client-runtime/src/voice-input/controller";

const mocks = vi.hoisted(() => ({
  prepare: vi.fn<() => Promise<void>>(),
  transcribe: vi.fn<(uri: string) => Promise<string>>(),
  download: vi.fn<() => Promise<void>>(),
  preferredLanguages: [] as unknown,
}));

vi.mock("react-native", () => ({
  Settings: { get: (key: string) => (key === "AppleLanguages" ? mocks.preferredLanguages : null) },
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    getParakeetState: () => ({ status: "ready", computeUnits: "neural-engine" }),
    downloadParakeet: mocks.download,
    cancelParakeetDownload: async () => {},
    removeParakeet: async () => {},
    prepareParakeet: mocks.prepare,
    transcribeWithParakeet: mocks.transcribe,
    addListener: () => ({ remove() {} }),
  }),
}));

import {
  parakeetDictationError,
  parakeetDownloadError,
  parakeetModel,
  parakeetSpacingLocale,
} from "./parakeet.ios";

const nativeError = (code: string) => Object.assign(new Error(code), { code });

/** One dictation through the controller the composers use, on Parakeet. */
function createDictation(text = "") {
  const ended = Promise.withResolvers<void>();
  const commits: string[] = [];
  const recorder = {
    uri: "file:///voice.m4a",
    prepareToRecordAsync: async () => {},
    record: vi.fn(),
    stop: vi.fn(async () => {}),
  };
  const controller = new VoiceInputController({
    recorder,
    getTranscriber: () => parakeetModel!.transcriber(),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: () => {},
    readDraft: () => ({
      ownerKey: "thread",
      text,
      selection: { start: text.length, end: text.length },
    }),
    commitDraft: (next) => commits.push(next),
    onStateChange: (state) => {
      if (state.phase === "idle" || state.phase === "error") ended.resolve();
    },
  });
  return { controller, recorder, commits, ended: ended.promise };
}

beforeEach(() => {
  vi.resetAllMocks();
  resetVoiceInputGlobalsForTests();
  mocks.preferredLanguages = ["en-US"];
  mocks.prepare.mockResolvedValue();
  mocks.transcribe.mockResolvedValue("Hello there.");
});

describe("Parakeet native errors", () => {
  it.each([
    ["ERR_PARAKEET_NOT_DOWNLOADED", "unavailable", "Download Parakeet in Settings → Voice."],
    ["ERR_PARAKEET_DAMAGED", "unavailable", "Download Parakeet in Settings → Voice."],
    [
      "ERR_PARAKEET_LOAD_FAILED",
      "transcription-failed",
      "Parakeet could not be loaded. Try again.",
    ],
    [
      "ERR_PARAKEET_UNSUPPORTED",
      "unavailable",
      "Parakeet needs a newer device. See Settings → Voice.",
    ],
    ["ERR_SOMETHING_ELSE", "transcription-failed", "Voice transcription failed."],
  ])("maps %s to %s", (code, kind, message) => {
    expect(parakeetDictationError(nativeError(code))).toMatchObject({ code: kind, message });
  });

  it("maps a clip too short for Parakeet to no speech", () => {
    expect(parakeetDictationError(nativeError("ERR_PARAKEET_NO_SPEECH"))).toBe("no-speech");
  });

  it.each([
    ["ERR_PARAKEET_CANCELLED", null],
    ["ERR_PARAKEET_INTERRUPTED", null],
    ["ERR_PARAKEET_STORAGE", "Not enough free storage. Parakeet needs about 480 MB."],
    [
      "ERR_PARAKEET_DOWNLOAD_FAILED",
      "Parakeet could not be downloaded. Check your connection and try again.",
    ],
  ])("explains a download that ended with %s", (code, message) => {
    expect(parakeetDownloadError(nativeError(code))).toBe(message);
  });

  it("resolves a download with the message to show", async () => {
    mocks.download.mockRejectedValueOnce(nativeError("ERR_PARAKEET_STORAGE"));
    expect(await parakeetModel!.download()).toBe(
      "Not enough free storage. Parakeet needs about 480 MB.",
    );
    mocks.download.mockResolvedValueOnce();
    expect(await parakeetModel!.download()).toBeNull();
  });
});

describe("parakeetSpacingLocale", () => {
  it.each([
    [["el-GR", "en-US"], "el-GR"],
    [["ja-JP", "uk-UA"], "uk-UA"],
    [["zh-Hans-CN", "ko-KR"], "en"],
    [[], "en"],
  ])("spaces %o text as %s", (preferred, locale) => {
    expect(parakeetSpacingLocale(preferred)).toBe(locale);
  });
});

describe("Parakeet dictation", () => {
  it("records while the model loads and inserts the transcript after ✓", async () => {
    const load = Promise.withResolvers<void>();
    mocks.prepare.mockReturnValue(load.promise);
    const dictation = createDictation("Note:");

    await dictation.controller.start();
    expect(dictation.recorder.record).toHaveBeenCalledOnce();
    load.resolve();
    await dictation.controller.stop();

    expect(mocks.transcribe).toHaveBeenCalledWith("file:///voice.m4a");
    expect(dictation.commits).toEqual(["Note: Hello there."]);
  });

  // A17, A19: a failed load keeps recording; the reason arrives at ✓.
  it("keeps recording when the model fails to load and reports it after ✓", async () => {
    mocks.prepare.mockRejectedValue(nativeError("ERR_PARAKEET_DAMAGED"));
    mocks.transcribe.mockRejectedValue(nativeError("ERR_PARAKEET_NOT_DOWNLOADED"));
    const dictation = createDictation();

    await dictation.controller.start();
    expect(dictation.controller.currentState.phase).toBe("recording");
    await dictation.controller.stop();

    expect(dictation.controller.currentState).toMatchObject({
      phase: "error",
      error: "Download Parakeet in Settings → Voice.",
    });
    expect(dictation.commits).toEqual([]);
  });

  // A19: a load failure that is not corruption keeps the download, so it never asks for one.
  it("asks to try again when a kept download fails to load", async () => {
    mocks.prepare.mockRejectedValue(nativeError("ERR_PARAKEET_LOAD_FAILED"));
    mocks.transcribe.mockRejectedValue(nativeError("ERR_PARAKEET_LOAD_FAILED"));
    const dictation = createDictation();

    await dictation.controller.start();
    await dictation.controller.stop();

    expect(dictation.controller.currentState).toMatchObject({
      phase: "error",
      error: "Parakeet could not be loaded. Try again.",
      errorAction: "retry",
    });
    expect(dictation.commits).toEqual([]);
  });

  // A16
  it("reports no speech for a clip Parakeet rejects as too short", async () => {
    mocks.transcribe.mockRejectedValue(nativeError("ERR_PARAKEET_NO_SPEECH"));
    const dictation = createDictation();
    await dictation.controller.start();
    await dictation.controller.stop();
    expect(dictation.controller.currentState).toMatchObject({
      phase: "error",
      error: "No speech was detected.",
      errorCode: "no-speech",
    });
  });

  // A20b: Settings cancels a Parakeet dictation before removing the model.
  it("is in use from start until the dictation ends", async () => {
    const transcription = Promise.withResolvers<string>();
    mocks.transcribe.mockReturnValue(transcription.promise);
    const dictation = createDictation();
    expect(parakeetModel!.isInUse()).toBe(false);

    await dictation.controller.start();
    expect(parakeetModel!.isInUse()).toBe(true);
    const stopping = dictation.controller.stop();
    expect(parakeetModel!.isInUse()).toBe(true);
    dictation.controller.cancel();
    transcription.resolve("late");
    await stopping;
    await dictation.ended;

    expect(parakeetModel!.isInUse()).toBe(false);
    expect(dictation.commits).toEqual([]);
  });

  it("drops a transcript that finishes after cancellation", async () => {
    const transcription = Promise.withResolvers<string>();
    mocks.transcribe.mockReturnValue(transcription.promise);
    const controller = new AbortController();
    const prepared = await parakeetModel!.transcriber().prepare({ signal: controller.signal });
    const result = prepared
      .transcribe("file:///voice.m4a", { signal: controller.signal })
      .catch((error: unknown) => error);
    controller.abort();
    transcription.resolve("Hello there.");
    const error = await result;
    expect(error).toBeInstanceOf(VoiceTranscriptionError);
    expect(error).toMatchObject({ code: "cancelled" });
  });
});
