import { DEFAULT_CLIENT_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import type { CoreSpeechCatalog } from "../../domain/settings/CoreSettingsDomain.ts";
import { I18n } from "../../i18n/I18n.ts";
import { SpeechReadError, coreErrorText } from "../../services/SettingsCoreApi.ts";
import { Toast } from "../../ui/index.ts";
import {
  RefreshCatalog,
  RunModelAction,
  VoiceModelBrowser,
  VoiceModelBrowserMessage,
} from "./VoiceModelBrowser.ts";
import {
  CheckDictation,
  FinishTest,
  StartTest,
  TranscriptionTest,
  TranscriptionTestMessage,
} from "./VoiceTranscriptionTest.ts";

const catalog: CoreSpeechCatalog = {
  status: {
    supported: true,
    reason: null,
    modelId: "base",
    model: "Base",
    state: "ready",
    supportsStreaming: true,
    supportsTranslation: false,
    supportsLanguageDetection: false,
    languages: ["en"],
    acceleration: "auto",
    modelUnloadTimeout: "min_15",
    gpuDevices: [],
    benchmarkTier: "accelerated",
    supportsModelLinking: true,
  },
  models: [
    {
      id: "base",
      name: "Base",
      description: "",
      size: 100,
      languages: ["en"],
      accuracy: 1,
      speed: 1,
      recommended: false,
      active: true,
      state: "installed",
      downloaded: null,
      supportsStreaming: true,
      supportsTranslation: false,
      supportsLanguageDetection: true,
    },
    {
      id: "large",
      name: "Large",
      description: "",
      size: 900,
      languages: ["en"],
      accuracy: 1,
      speed: 1,
      recommended: false,
      active: false,
      state: "downloadable",
      downloaded: null,
      supportsStreaming: false,
      supportsTranslation: false,
      supportsLanguageDetection: true,
    },
  ],
};

const owner = { authenticated: true, scopes: ["settings:write", "filesystem:read"], failed: false };

describe("Voice model browser", () => {
  it.effect("a failed catalog read is apps/web's toast, with nothing in its place", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(VoiceModelBrowser, {
        environmentId: EnvironmentId.make("local"),
        part: "models",
        language: "auto",
        active: false,
      });
      s.shared(I18n, { locale: "en" })
        .loaded("grants", owner)
        .loaded("client", DEFAULT_CLIENT_SETTINGS)
        .loadFailed("catalog", new SpeechReadError({ path: "/api/voice/models", cause: "offline" }))
        .sent(
          Toast.Owner,
          Toast.add({
            id: "speech-models-load",
            variant: "error",
            title: "Could not load transcription models",
            description: coreErrorText(
              new SpeechReadError({ path: "/api/voice/models", cause: "offline" }),
            ),
          }),
        );
    }),
  );

  it.effect("a download polls progress until it ends, and a failure is a toast", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(VoiceModelBrowser, {
        environmentId: EnvironmentId.make("local"),
        part: "models",
        language: "auto",
        active: false,
      });
      s.shared(I18n, { locale: "en" })
        .loaded("catalog", catalog)
        .loaded("grants", owner)
        .loaded("client", DEFAULT_CLIENT_SETTINGS);
      assert.deepStrictEqual(s.subscriptions, []);

      s.send(
        VoiceModelBrowserMessage.PressedAction({
          action: { _tag: "Download", modelId: "large" },
          failureTitle: "Could not download the model",
        }),
      ).expectExact(RunModelAction);
      assert.strictEqual(s.model.requestedDownload, "large");
      assert.deepStrictEqual(s.subscriptions, ["speech-download-progress"]);
      // The download keeps running while each tick reads the catalog again.
      s.keepPending(RunModelAction)
        .send(VoiceModelBrowserMessage.TickedProgress())
        .resolve(RefreshCatalog, VoiceModelBrowserMessage.Refreshed());

      s.resolve(
        RunModelAction,
        VoiceModelBrowserMessage.CompletedAction({
          action: { _tag: "Download", modelId: "large" },
          failure: { title: "Could not download the model", description: "Offline" },
        }),
      ).sent(
        Toast.Owner,
        Toast.add({
          id: "speech-model-action",
          variant: "error",
          title: "Could not download the model",
          description: "Offline",
        }),
      );
      assert.isNull(s.model.requestedDownload);
      assert.deepStrictEqual(s.subscriptions, []);
    }),
  );

  it.effect("Use existing links the pasted path and clears it once it worked", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(VoiceModelBrowser, {
        environmentId: EnvironmentId.make("local"),
        part: "models",
        language: "auto",
        active: false,
      });
      s.shared(I18n, { locale: "en" })
        .loaded("catalog", catalog)
        .loaded("grants", owner)
        .loaded("client", DEFAULT_CLIENT_SETTINGS)
        .send(VoiceModelBrowserMessage.UpdatedExistingPath({ value: "  /models/base.bin " }))
        .send(VoiceModelBrowserMessage.SubmittedExistingPath())
        .expectExact(RunModelAction);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        environmentId: "local",
        action: { _tag: "Link", path: "/models/base.bin" },
        failureTitle: "Could not use a model from that path",
      });
      s.resolve(
        RunModelAction,
        VoiceModelBrowserMessage.CompletedAction({
          action: { _tag: "Link", path: "/models/base.bin" },
          failure: null,
        }),
      );
      assert.strictEqual(s.model.existingPath, "");
      assert.isFalse(s.model.busy);
    }),
  );
});

describe("Voice model test", () => {
  const props = {
    model: catalog.models[0]!,
    comparisonLanguages: ["en"],
    busy: false,
    canCancel: true,
    hidden: false,
  };

  it.effect("records through dictation without cleanup and shows what was heard", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TranscriptionTest, props);
      s.shared(I18n, { locale: "en" }).resolve(
        CheckDictation,
        TranscriptionTestMessage.CheckedAvailable({ available: true }),
      );
      s.send(TranscriptionTestMessage.PressedTest()).expectExact(StartTest);
      assert.strictEqual(s.model.phase, "starting");
      assert.isTrue(s.model.showTranscript);

      s.resolve(StartTest, TranscriptionTestMessage.StartedRecording());
      assert.deepStrictEqual(s.subscriptions, ["transcription-test-preview"]);
      s.send(
        TranscriptionTestMessage.ReceivedPreview({
          preview: { committed: "hello", tentative: " wor" },
        }),
      );
      assert.deepStrictEqual(s.model.preview, { committed: "hello", tentative: " wor" });

      s.send(TranscriptionTestMessage.PressedFinish()).expectExact(FinishTest);
      s.resolve(FinishTest, TranscriptionTestMessage.Transcribed({ transcript: "hello world" }));
      assert.strictEqual(s.model.phase, "idle");
      assert.strictEqual(s.model.transcript, "hello world");
      assert.isNull(s.model.preview);
    }),
  );

  it.effect("a silent test shows a quiet note that clears itself, as apps/web (#56593)", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TranscriptionTest, props);
      s.shared(I18n, { locale: "en" })
        .resolve(CheckDictation, TranscriptionTestMessage.CheckedAvailable({ available: true }))
        .send(TranscriptionTestMessage.PressedTest())
        .resolve(StartTest, TranscriptionTestMessage.StartedRecording())
        .send(TranscriptionTestMessage.PressedFinish())
        .resolve(FinishTest, TranscriptionTestMessage.Transcribed({ transcript: "" }));
      assert.strictEqual(s.model.phase, "silent");
      assert.isNull(s.model.transcript);
      assert.deepStrictEqual(s.subscriptions, ["transcription-test-quiet"]);
      s.send(TranscriptionTestMessage.ElapsedQuietNoSpeech());
      assert.strictEqual(s.model.phase, "idle");
      assert.deepStrictEqual(s.subscriptions, []);
    }),
  );

  it.effect("an environment that can't transcribe says so in a toast", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TranscriptionTest, props);
      s.shared(I18n, { locale: "en" })
        .resolve(CheckDictation, TranscriptionTestMessage.CheckedAvailable({ available: true }))
        .send(TranscriptionTestMessage.PressedTest())
        .resolve(StartTest, TranscriptionTestMessage.Unavailable({ reason: "No GPU" }))
        .sent(
          Toast.Owner,
          Toast.add({
            id: "transcription-test",
            variant: "error",
            title: "Voice input is not available",
            description: "No GPU",
          }),
        );
      assert.strictEqual(s.model.phase, "idle");
    }),
  );
});
