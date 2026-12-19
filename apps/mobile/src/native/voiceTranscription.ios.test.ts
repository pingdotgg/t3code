import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  VoiceInputController,
  VoiceTranscriptionError,
  type LiveVoiceOptions,
} from "@t3tools/client-runtime/voice-input";
import { resetVoiceInputGlobalsForTests } from "../../../../packages/client-runtime/src/voice-input/controller";

const mocks = vi.hoisted(() => ({
  isAvailable: vi.fn<() => boolean>(),
  prepare: vi.fn<(locale: string) => Promise<string | null>>(),
  transcribe: vi.fn<(uri: string, locale: string) => Promise<string>>(),
  preferredLanguages: [] as ReadonlyArray<string>,
}));

vi.mock("gt-react-native", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react-native")>()),
  getNativeLocales: () => mocks.preferredLanguages,
}));

const native = vi.hoisted(() => ({
  isAvailable: vi.fn(),
  prepare: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  cancel: vi.fn(),
  addListener: vi.fn(),
  remove: vi.fn(),
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: (name: string) =>
    name === "T3VoiceInput"
      ? native
      : {
          isAppleSpeechAvailable: mocks.isAvailable,
          prepareAppleSpeech: mocks.prepare,
          transcribeWithAppleSpeech: mocks.transcribe,
        },
}));

import { prepareVoiceStreaming, startVoiceStreaming } from "./voiceStreaming.ios";
import { getLocalVoiceTranscriber } from "./voiceTranscription.ios";

function useLanguages(preferred: ReadonlyArray<string>, appLocale: string) {
  mocks.preferredLanguages = preferred;
  const resolvedOptions = Intl.DateTimeFormat().resolvedOptions();
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
    ...resolvedOptions,
    locale: appLocale,
  });
}

/** Prepares and transcribes one recording, resolving with the error when either step fails. */
async function transcribeOnce(signal = new AbortController().signal) {
  const transcriber = (await getLocalVoiceTranscriber())!;
  return transcriber
    .prepare({ signal })
    .then(async (prepared) => {
      const text = await prepared.transcribe("file:///voice.m4a", { signal });
      return { text, locale: prepared.locale };
    })
    .catch((error: unknown) => error);
}

/** Drives one on-device dictation through the controller the composer uses. */
function createDictation() {
  const recorder = {
    uri: "file:///voice.m4a",
    prepareToRecordAsync: async () => {},
    record: vi.fn(),
    stop: vi.fn(async () => {}),
  };
  const commits: string[] = [];
  const deleted: string[] = [];
  const ended = Promise.withResolvers<void>();
  const controller = new VoiceInputController({
    recorder,
    getTranscriber: () => ({
      prepare: async (options) => (await getLocalVoiceTranscriber())!.prepare(options),
    }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: (uri) => deleted.push(uri),
    readDraft: () => ({
      ownerKey: "environment:thread",
      text: "",
      selection: { start: 0, end: 0 },
      revision: 1,
    }),
    commitDraft: (text) => commits.push(text),
    onStateChange: (state) => {
      if (state.phase === "idle" || state.phase === "error") ended.resolve();
    },
  });
  return { controller, recorder, commits, deleted, ended: ended.promise };
}

beforeEach(() => {
  vi.resetAllMocks();
  resetVoiceInputGlobalsForTests();
  useLanguages([], "sv-SE");
  native.isAvailable.mockReturnValue(false);
  native.prepare.mockResolvedValue("sv-SE");
  mocks.isAvailable.mockReturnValue(true);
  mocks.prepare.mockResolvedValue("sv-SE");
  mocks.transcribe.mockResolvedValue("Hej världen.");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getLocalVoiceTranscriber", () => {
  it.each([
    {
      case: "the app locale when the device list is unavailable",
      preferred: [],
      supported: ["en-US"],
      tried: ["en-US"],
    },
    {
      case: "a spoken language ahead of the English app locale",
      preferred: ["ko-KR", "en-US"],
      supported: ["ko-KR", "en-US"],
      tried: ["ko-KR"],
    },
    {
      case: "the next preferred language after an unsupported one",
      preferred: ["gsw-CH", "de-CH", "en-US"],
      supported: ["de-CH", "en-US"],
      tried: ["gsw-CH", "de-CH"],
    },
  ])("prepares $case", async ({ preferred, supported, tried }) => {
    useLanguages(preferred, "en-US");
    mocks.prepare.mockImplementation(async (candidate) => {
      if (!supported.includes(candidate)) return null;
      return candidate;
    });

    const locale = tried.at(-1)!;
    expect(await transcribeOnce()).toEqual({ text: "Hej världen.", locale });
    expect(mocks.prepare.mock.calls.map(([candidate]) => candidate)).toEqual(tried);
    expect(mocks.transcribe).toHaveBeenCalledWith("file:///voice.m4a", locale);
  });

  it("records while Apple prepares its speech model and transcribes once it is ready", async () => {
    const nativePrepare = Promise.withResolvers<string | null>();
    mocks.prepare.mockReturnValue(nativePrepare.promise);
    const dictation = createDictation();

    await dictation.controller.start();
    expect(dictation.recorder.record).toHaveBeenCalledOnce();
    expect(dictation.controller.currentState.phase).toBe("recording");

    const stopping = dictation.controller.stop();
    nativePrepare.resolve("sv-SE");
    await stopping;

    expect(mocks.transcribe).toHaveBeenCalledOnce();
    expect(dictation.commits).toEqual(["Hej världen."]);
    expect(dictation.deleted).toEqual(["file:///voice.m4a"]);
  });

  it.each(["cancel"] as const)(
    "discards early audio without a late commit after %s",
    async (ending) => {
      const nativePrepare = Promise.withResolvers<string | null>();
      mocks.prepare.mockReturnValue(nativePrepare.promise);
      const dictation = createDictation();
      await dictation.controller.start();

      let finishing: Promise<void> | undefined;
      const cancelled = ending === "cancel" || ending === "cancel after stop";
      if (ending.endsWith("after stop")) finishing = dictation.controller.stop();
      if (cancelled) {
        dictation.controller.cancel();
      } else {
        nativePrepare.reject(Object.assign(new Error("download failed"), { code: "Network" }));
      }
      await finishing;
      await dictation.ended;

      const next = createDictation();
      mocks.prepare.mockResolvedValue("sv-SE");
      await next.controller.start();
      expect(next.controller.currentState.phase).toBe("recording");
      expect(dictation.deleted).toEqual(["file:///voice.m4a"]);
      expect(mocks.transcribe).not.toHaveBeenCalled();
      await next.controller.stop();
      expect(next.commits).toEqual(["Hej världen."]);
      nativePrepare.resolve("sv-SE");

      expect(dictation.commits).toEqual([]);
      expect(dictation.recorder.stop).toHaveBeenCalled();
      expect(dictation.controller.currentState).toMatchObject(
        cancelled
          ? { phase: "idle" }
          : { phase: "error", error: "Voice transcription could not prepare this language." },
      );
    },
  );
  it("prefers live capture and keeps file transcription as its fallback", async () => {
    native.isAvailable.mockReturnValue(true);
    const options = { signal: new AbortController().signal };

    const prepared = await (await getLocalVoiceTranscriber())!.prepare(options);

    expect(native.prepare).toHaveBeenCalledOnce();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(prepared.locale).toBe("sv-SE");
    expect(prepared.startStreaming).toBeTypeOf("function");
    const fallback = await prepared.prepareFileFallback!(options);
    expect(fallback.startStreaming).toBeUndefined();
    await expect(fallback.transcribe("file:///voice.m4a", options)).resolves.toBe("Hej världen.");
  });

  it("uses file transcription when live preparation fails", async () => {
    native.isAvailable.mockReturnValue(true);
    native.prepare.mockRejectedValueOnce(new Error("assets unavailable"));
    const options = { signal: new AbortController().signal };

    const prepared = await (await getLocalVoiceTranscriber())!.prepare(options);

    expect(mocks.prepare).toHaveBeenCalledOnce();
    expect(prepared.startStreaming).toBeUndefined();
  });

  it("reports the live failure when there is no file fallback", async () => {
    native.isAvailable.mockReturnValue(true);
    mocks.isAvailable.mockReturnValue(false);
    native.prepare.mockRejectedValueOnce(
      new VoiceTranscriptionError({
        code: "unavailable",
        message: "Live voice transcription is unavailable.",
      }),
    );

    const error = await (await getLocalVoiceTranscriber())!
      .prepare({ signal: new AbortController().signal })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(VoiceTranscriptionError);
    expect(error).toMatchObject({ code: "unavailable" });
  });

  it("is unavailable when neither capture path is", async () => {
    mocks.isAvailable.mockReturnValue(false);

    await expect(getLocalVoiceTranscriber()).resolves.toBeNull();
  });
});

describe("live Apple Speech capture", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((next, fail) => {
      resolve = next;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  function options(signal = new AbortController().signal): LiveVoiceOptions {
    return { signal, onTranscript: vi.fn(), onError: vi.fn(), onEnd: vi.fn() };
  }

  /** Starts a session and returns its native event emitter. */
  async function started(callbacks = options()) {
    const session = await startVoiceStreaming("en-AU", 300, callbacks);
    const sessionId = native.start.mock.calls[0]![0];
    const listener = native.addListener.mock.calls[0]![1];
    return { session, callbacks, emit: (event: object) => listener({ sessionId, ...event }) };
  }

  beforeEach(() => {
    native.isAvailable.mockReturnValue(true);
    native.prepare.mockResolvedValue("en-AU");
    native.start.mockResolvedValue(undefined);
    native.stop.mockResolvedValue("Final words.");
    native.cancel.mockResolvedValue(undefined);
    native.addListener.mockReturnValue({ remove: native.remove });
  });

  it("streams this session's words, levels, limit and interruptions until stop", async () => {
    const { session, callbacks, emit } = await started();
    native.addListener.mock.calls[0]![1]({ sessionId: "old", transcript: "Old words" });
    emit({ transcript: "New words" });
    emit({ durationMillis: 1800, metering: -20 });
    emit({ ended: true });
    emit({ error: "Interrupted" });

    expect(callbacks.onTranscript).toHaveBeenCalledExactlyOnceWith("New words");
    expect(session.getStatus()).toEqual({ durationMillis: 1800, metering: -20 });
    expect(callbacks.onEnd).toHaveBeenCalledOnce();
    expect(callbacks.onError).toHaveBeenCalledWith("Interrupted");
    await expect(session.stop()).resolves.toBe("Final words.");
    emit({ transcript: "Late words" });
    await session.cancel();
    expect(callbacks.onTranscript).toHaveBeenCalledOnce();
    expect(native.remove).toHaveBeenCalled();
    expect(native.cancel).not.toHaveBeenCalled();
  });

  it("settles a cancelled startup only after native capture has stopped", async () => {
    const start = deferred<void>();
    const cancelEntered = deferred<void>();
    const cancelled = deferred<void>();
    native.start.mockReturnValue(start.promise);
    native.cancel.mockImplementation(() => {
      cancelEntered.resolve();
      return cancelled.promise;
    });
    const abort = new AbortController();
    const settled = vi.fn();
    const result = startVoiceStreaming("en-AU", 300, options(abort.signal)).catch((error) => {
      settled();
      return error;
    });

    abort.abort();
    expect(native.cancel).not.toHaveBeenCalled();
    start.resolve();
    await cancelEntered.promise;
    expect(settled).not.toHaveBeenCalled();
    cancelled.resolve();
    await expect(result).resolves.toMatchObject({ code: "cancelled" });
  });

  it("turns an error during startup into a rejection after native cleanup", async () => {
    const start = deferred<void>();
    native.start.mockReturnValue(start.promise);
    const callbacks = options();
    const result = startVoiceStreaming("en-AU", 300, callbacks).catch((error: unknown) => error);
    native.addListener.mock.calls[0]![1]({
      sessionId: native.start.mock.calls[0]![0],
      error: "Live dictation was interrupted.",
    });
    start.resolve();

    await expect(result).resolves.toMatchObject({
      code: "transcription-failed",
      message: "Live dictation was interrupted.",
    });
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(native.cancel).toHaveBeenCalledOnce();
  });

  it.each([
    ["ERR_VOICE_UNAVAILABLE", "unavailable", "unavailable"],
    ["ERR_VOICE_BUSY", "transcription-failed", "already active"],
    ["ERR_VOICE_AUDIO_FORMAT", "transcription-failed", "configure audio capture"],
  ] as const)(
    "cancels capture and maps native startup error %s",
    async (nativeCode, code, text) => {
      native.start.mockRejectedValueOnce({ code: nativeCode });

      const error = await startVoiceStreaming("en-AU", 300, options()).catch(
        (cause: unknown) => cause,
      );

      expect(error).toBeInstanceOf(VoiceTranscriptionError);
      expect(error).toMatchObject({ code, message: expect.stringContaining(text) });
      expect(native.cancel).toHaveBeenCalledOnce();
      expect(native.remove).toHaveBeenCalledOnce();
    },
  );

  it("cancels native capture once on abort and drops late events", async () => {
    const abort = new AbortController();
    const { session, callbacks, emit } = await started(options(abort.signal));
    abort.abort();
    emit({ transcript: "Late" });
    await session.cancel();
    expect(native.cancel).toHaveBeenCalledOnce();
    expect(callbacks.onTranscript).not.toHaveBeenCalled();
  });

  it("prepares the language and reports unsupported or unavailable engines", async () => {
    await expect(prepareVoiceStreaming("en-AU", options())).resolves.toBe("en-AU");
    native.prepare.mockResolvedValueOnce(null);
    await expect(prepareVoiceStreaming("xx", options())).rejects.toMatchObject({
      code: "unsupported-locale",
    });
    native.prepare.mockRejectedValueOnce({ code: "ERR_VOICE_UNAVAILABLE" });
    await expect(prepareVoiceStreaming("en-AU", options())).rejects.toMatchObject({
      code: "unavailable",
    });
  });

  it("stops waiting for a model on abort, and a late native failure does not reach the retry", async () => {
    const abandoned = deferred<string | null>();
    native.prepare.mockReturnValueOnce(abandoned.promise);
    const abort = new AbortController();
    const result = prepareVoiceStreaming("en-AU", options(abort.signal));

    abort.abort();
    await expect(result).rejects.toMatchObject({ code: "cancelled" });

    const next = deferred<string | null>();
    native.prepare.mockReturnValueOnce(next.promise);
    const retry = prepareVoiceStreaming("en-AU", options());
    abandoned.reject({ code: "ERR_VOICE_UNAVAILABLE" });
    next.resolve("en-AU");
    await expect(retry).resolves.toBe("en-AU");
  });
});
