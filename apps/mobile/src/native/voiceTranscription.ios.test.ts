import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { VoiceInputController } from "@t3tools/client-runtime/voice-input";
import { resetVoiceInputGlobalsForTests } from "../../../../packages/client-runtime/src/voice-input/controller";

const mocks = vi.hoisted(() => ({
  isAvailable: vi.fn<() => boolean>(),
  keyboardLanguage: vi.fn<() => Promise<string | null>>(),
  prepare: vi.fn<(locale: string) => Promise<string | null>>(),
  transcribe: vi.fn<(uri: string, locale: string) => Promise<string>>(),
  preferredLanguages: [] as ReadonlyArray<string>,
}));

vi.mock("gt-react-native", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react-native")>()),
  getNativeLocales: () => mocks.preferredLanguages,
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    isAppleSpeechAvailable: mocks.isAvailable,
    keyboardLanguage: mocks.keyboardLanguage,
    prepareAppleSpeech: mocks.prepare,
    transcribeWithAppleSpeech: mocks.transcribe,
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
  mocks.keyboardLanguage.mockResolvedValue(null);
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
    {
      case: "the keyboard language ahead of an English phone",
      keyboard: "pt-BR",
      preferred: ["en-US"],
      supported: ["pt-BR", "en-US"],
      tried: ["pt-BR"],
    },
    {
      case: "the phone language after an unsupported keyboard",
      keyboard: "gsw-CH",
      preferred: ["en-US"],
      supported: ["en-US"],
      tried: ["gsw-CH", "en-US"],
    },
  ])("prepares $case", async ({ keyboard, preferred, supported, tried }) => {
    mocks.keyboardLanguage.mockResolvedValue(keyboard ?? null);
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

  it.each([
    { device: "en-US", expected: { text: "Hej världen.", locale: "en-US" } },
    { device: null, expected: expect.objectContaining({ code: "preparation-failed" }) },
  ])(
    "tries the phone language ($device) after the keyboard model fails to download",
    async ({ device, expected }) => {
      mocks.keyboardLanguage.mockResolvedValue("pt-BR");
      useLanguages(["en-US"], "en-US");
      mocks.prepare.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(device);

      expect(await transcribeOnce()).toEqual(expected);
      expect(mocks.prepare.mock.calls).toEqual([["pt-BR"], ["en-US"]]);
    },
  );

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

  it("discards early audio without a late commit after cancel", async () => {
    const nativePrepare = Promise.withResolvers<string | null>();
    mocks.prepare.mockReturnValue(nativePrepare.promise);
    const dictation = createDictation();
    await dictation.controller.start();

    dictation.controller.cancel();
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
    expect(dictation.controller.currentState).toMatchObject({ phase: "idle" });
  });
});
