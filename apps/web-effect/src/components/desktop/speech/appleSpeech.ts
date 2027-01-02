import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { desktopBridge } from "../../../lib/desktop.ts";

/** On-device dictation through macOS 26 SpeechAnalyzer, in the desktop app only. */
export const appleSpeechBridge = desktopBridge?.appleSpeech;

export class AppleSpeechError extends Schema.TaggedError<AppleSpeechError>()("AppleSpeechError", {
  reason: Schema.Literals(["unavailable", "unsupported-locale", "failed"]),
  cause: Schema.optional(Schema.Defect()),
  /** The recording ComposerApi kept for Retry when the transcription failed. */
  recording: Schema.optional(Schema.String),
}) {
  /** An untranslated `msg` key; callers resolve it with their locale. */
  override get message(): string {
    switch (this.reason) {
      case "unsupported-locale":
        return msg("Apple Speech does not support this language.");
      case "unavailable":
        return msg("Apple Speech is not available on this Mac.");
      case "failed":
        return msg("Could not transcribe this recording.");
    }
  }
}

const languageOf = (locale: string) => locale.toLowerCase().split(/[-_]/)[0];

/** apps/web's resolveAppleSpeechLocale: the preference when supported, else the OS's first supported. */
const resolveLocale = (available: ReadonlyArray<string>, preference: string) => {
  const supports = (locale: string) =>
    available.some((candidate) => languageOf(candidate) === languageOf(locale));
  // The packaged app pins `navigator.language` to en-US, so "auto" asks the OS.
  const system = desktopBridge?.getPreferredSystemLanguages?.() ?? [];
  if (preference !== "auto" && supports(preference)) return preference;
  return system.find(supports) ?? system[0] ?? navigator.language;
};

/** Transcribes 16 kHz mono float32 PCM on this Mac; the audio never leaves it. */
export const transcribeWithAppleSpeech = Effect.fn("appleSpeech.transcribe")(function* (
  pcm: Uint8Array,
  speechLanguage: string,
) {
  const bridge = appleSpeechBridge;
  if (!bridge) return yield* new AppleSpeechError({ reason: "unavailable" });
  const attempt = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) => new AppleSpeechError({ reason: "failed", cause }),
    });
  const locales = yield* attempt(() => bridge.supportedLocales());
  if (locales.length === 0) return yield* new AppleSpeechError({ reason: "unavailable" });
  const prepared = yield* attempt(() => bridge.prepare(resolveLocale(locales, speechLanguage)));
  if (!prepared.ok) return yield* new AppleSpeechError({ reason: prepared.code });
  const result = yield* attempt(() => bridge.transcribe({ locale: prepared.value, pcm }));
  if (!result.ok) return yield* new AppleSpeechError({ reason: result.code });
  return result.value.trim();
});
