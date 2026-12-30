import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { msg } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import { throwIfVoiceTranscriptionAborted, VoiceTranscriptionError } from "./transcription.ts";

// Endonyms keep the picker readable regardless of the interface language.
const languageNames = {
  "en-US": "English (US)",
  "en-GB": "English (UK)",
  "en-AU": "English (Australia)",
  "en-CA": "English (Canada)",
  "en-IN": "English (India)",
  "pt-BR": "Português (Brasil)",
  "pt-PT": "Português (Portugal)",
  "es-ES": "Español (España)",
  "es-MX": "Español (México)",
  "es-US": "Español (EE. UU.)",
  "fr-FR": "Français (France)",
  "fr-CA": "Français (Canada)",
  "de-DE": "Deutsch",
  "it-IT": "Italiano",
  "ja-JP": "日本語",
  "ko-KR": "한국어",
  "zh-CN": "中文（普通话）",
  "zh-TW": "中文（台灣）",
  "yue-CN": "粵語",
} as const;

const locales = Struct.keys(languageNames);
export const AppleDictationLocale = Schema.Literals(locales);
export type AppleDictationLocale = typeof AppleDictationLocale.Type;
export const isAppleDictationLocale = Schema.is(AppleDictationLocale);

export function appleDictationChoices(deviceLabel: string, selected: AppleDictationLocale | null) {
  return [
    { id: null, title: deviceLabel, selected: selected === null },
    ...locales.map((id) => ({ id, title: languageNames[id], selected: id === selected })),
  ];
}

const isTranscriptionError = Schema.is(VoiceTranscriptionError);

export async function prepareAppleDictationLocale(
  selected: AppleDictationLocale | null,
  preferred: readonly string[],
  prepare: (locale: string) => Promise<string | null | undefined>,
  signal: AbortSignal,
): Promise<string> {
  throwIfVoiceTranscriptionAborted(signal);
  for (const locale of selected ? [selected] : preferred) {
    let supported: string | null | undefined;
    try {
      supported = await prepare(locale);
    } catch (cause) {
      throwIfVoiceTranscriptionAborted(signal);
      if (isTranscriptionError(cause)) {
        if (cause.code === "unsupported-locale" && !selected) continue;
        throw cause;
      }
      throw new VoiceTranscriptionError({
        code: "preparation-failed",
        ...translatableMessage(msg("Voice transcription could not prepare this language.")),
        cause,
      });
    }
    throwIfVoiceTranscriptionAborted(signal);
    if (supported != null) return supported;
  }
  throw new VoiceTranscriptionError({
    code: "unsupported-locale",
    ...translatableMessage(
      selected
        ? msg("Voice transcription is not available for this language.")
        : msg("Voice transcription does not support any of your languages."),
    ),
  });
}

// The system download may continue after the user cancels this recording.
export async function waitForAppleDictationLocale(model: Promise<string>, signal: AbortSignal) {
  throwIfVoiceTranscriptionAborted(signal);
  const cancelled = Promise.withResolvers<void>();
  const cancel = () => cancelled.resolve();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await Promise.race([model, cancelled.promise]);
    throwIfVoiceTranscriptionAborted(signal);
    return model;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
