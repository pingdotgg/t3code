import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type * as ComposerApi from "../../../services/ComposerApi.ts";
import type * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";
import { appleSpeechBridge, transcribeWithAppleSpeech } from "./appleSpeech.ts";

/** Whether this device chose Apple Speech, which only the macOS desktop app offers. */
export const dictatesOnDevice = (core: SettingsCoreApi.SettingsCoreApi["Service"]) =>
  appleSpeechBridge
    ? Stream.runHead(core.devicePreferences).pipe(
        Effect.map(
          (preferences) =>
            Option.isSome(preferences) && preferences.value.voiceDestination === "device",
        ),
      )
    : Effect.succeed(false);

/** Whether dictation works here: Apple Speech on this Mac, or the environment's transcriber. */
export const dictationAvailable = Effect.fn("dictation.available")(function* (
  api: ComposerApi.ComposerApi["Service"],
  core: SettingsCoreApi.SettingsCoreApi["Service"],
) {
  // Apple Speech dictates on this Mac without the environment's transcriber.
  return (yield* dictatesOnDevice(core)) || (yield* api.voice.available);
});

/** Ends the recording `api.voice.start` began and transcribes it where the user chose. */
export const finishDictation = Effect.fn("dictation.finish")(function* (
  api: ComposerApi.ComposerApi["Service"],
  core: SettingsCoreApi.SettingsCoreApi["Service"],
) {
  if (!(yield* dictatesOnDevice(core))) return yield* api.voice.stop;
  const pcm = yield* api.voice.stopRecording;
  if (pcm === null) return "";
  const settings = yield* Stream.runHead(core.clientSettings);
  const language = Option.match(settings, {
    onNone: () => "auto",
    onSome: (value) => value.speechLanguage,
  });
  return yield* transcribeWithAppleSpeech(pcm, language);
});
