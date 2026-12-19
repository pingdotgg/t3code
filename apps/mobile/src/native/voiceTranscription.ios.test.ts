import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  VoiceInputController,
  type VoiceTranscriptSegment,
} from "@t3tools/client-runtime/voice-input";
import { resetVoiceInputGlobalsForTests } from "../../../../packages/client-runtime/src/voice-input/controller";

const mocks = vi.hoisted(() => ({
  isAvailable: vi.fn<() => boolean>(),
  prepare: vi.fn<(locale: string) => Promise<string | null>>(),
  transcribe: vi.fn<(uri: string, locale: string) => Promise<string>>(),
  transcribeSegments: vi.fn<() => Promise<ReadonlyArray<VoiceTranscriptSegment>>>(),
  preferredLanguages: [] as ReadonlyArray<string>,
}));

vi.mock("gt-react-native", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react-native")>()),
  getNativeLocales: () => mocks.preferredLanguages,
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    isAppleSpeechAvailable: mocks.isAvailable,
    prepareAppleSpeech: mocks.prepare,
    transcribeWithAppleSpeech: mocks.transcribe,
    transcribeAppleSpeechSegments: mocks.transcribeSegments,
  }),
}));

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
  mocks.isAvailable.mockReturnValue(true);
  mocks.prepare.mockResolvedValue("sv-SE");
  mocks.transcribe.mockResolvedValue("Hej världen.");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getLocalVoiceTranscriber", () => {
  it.each(["off", "casual", "clean"] as const)(
    "applies %s on the device to plain speech and timed markup",
    async (cleanupStyle) => {
      mocks.prepare.mockResolvedValue("en-US");
      const raw = [
        { startMs: 10, endMs: 150, text: "Hmm," },
        { startMs: 300, endMs: 950, text: "Uh, Check the the iOS API." },
      ];
      mocks.transcribeSegments.mockResolvedValue(raw);
      mocks.transcribe.mockResolvedValue(raw.map((s) => s.text).join(" "));
      const expected =
        cleanupStyle === "off"
          ? "Hmm, Uh, Check the the iOS API."
          : cleanupStyle === "clean"
            ? "Check the iOS API."
            : "check the iOS API";
      const transcriber = (await getLocalVoiceTranscriber())!;
      const options = { cleanupStyle, signal: new AbortController().signal };
      const plain = await transcriber.prepare(options);
      expect(await plain.transcribe("file:///voice.m4a", options)).toBe(expected);
      const onSegments = vi.fn();
      const timed = await transcriber.prepare({ ...options, onSegments });
      expect(await timed.transcribe("file:///walk.m4a", options)).toBe(expected);
      expect(onSegments).toHaveBeenCalledWith(
        cleanupStyle === "off" ? raw : [{ startMs: 300, endMs: 950, text: expected }],
      );
    },
  );
  it("keeps the timing of a question split across Apple Speech phrases", async () => {
    const segments = [
      { startMs: 0, endMs: 4000, text: "can you move this button to" },
      { startMs: 4000, endMs: 6000, text: "the right of the image?" },
    ];
    mocks.prepare.mockResolvedValue("en-US");
    mocks.transcribeSegments.mockResolvedValue(segments);
    const signal = new AbortController().signal;
    const onSegments = vi.fn();
    const transcriber = (await getLocalVoiceTranscriber())!;
    const prepared = await transcriber.prepare({ signal, onSegments });
    await expect(prepared.transcribe("file:///walk.m4a", { signal })).resolves.toBe(
      "Can you move this button to the right of the image?",
    );
    expect(onSegments).toHaveBeenCalledWith([
      { ...segments[0], text: "Can you move this button to" },
      segments[1],
    ]);
  });

  it.each([true, false])(
    "preserves the full Apple transcript with usable timing %s",
    async (timed) => {
      const segments = [
        { startMs: 200, endMs: 850, text: "First." },
        { startMs: 5_200, endMs: timed ? 6_100 : NaN, text: "Next." },
      ];
      mocks.transcribeSegments.mockResolvedValue(segments);
      const signal = new AbortController().signal;
      const onSegments = vi.fn();
      const transcriber = (await getLocalVoiceTranscriber())!;
      const prepared = await transcriber.prepare({ signal, onSegments });
      await expect(prepared.transcribe("file:///walk.m4a", { signal })).resolves.toBe(
        "First. Next.",
      );
      if (timed) expect(onSegments).toHaveBeenCalledWith(segments);
      else expect(onSegments).not.toHaveBeenCalled();
      expect(mocks.transcribe).not.toHaveBeenCalled();
    },
  );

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
});
