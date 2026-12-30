import * as Schema from "effect/Schema";
import { requireOptionalNativeModule } from "expo";
import { getNativeLocales, msg } from "gt-react-native";
import { translatableMessage } from "@t3tools/client-runtime/errors";

import {
  VoiceTranscriptionError,
  onDeviceDictationLocales,
  throwIfVoiceTranscriptionAborted,
  type PreparedVoiceTranscription,
  type VoiceTranscriber,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";

interface AppleSpeechModule {
  isAppleSpeechAvailable?: () => boolean;
  keyboardLanguage?: () => Promise<string | null>;
  prepareAppleSpeech: (locale: string) => Promise<string | null>;
  transcribeWithAppleSpeech: (uri: string, locale: string) => Promise<string>;
}

const native = requireOptionalNativeModule<AppleSpeechModule>("T3VoiceTranscription");
const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

function wrapError(
  code: "preparation-failed" | "transcription-failed",
  message: string,
  cause: unknown,
): VoiceTranscriptionError {
  if (isVoiceTranscriptionError(cause)) {
    return cause;
  }

  return new VoiceTranscriptionError({ code, ...translatableMessage(message), cause });
}

export async function getLocalVoiceTranscriber(): Promise<VoiceTranscriber | null> {
  // Availability is a device and OS check; which languages have a model only `prepare` knows.
  if (!native?.isAppleSpeechAvailable?.()) return null;
  const locales = [
    ...new Set([...getNativeLocales(), Intl.DateTimeFormat().resolvedOptions().locale]),
  ];
  return { prepare: (options) => prepareVoiceTranscription(native, locales, options) };
}

async function prepareVoiceTranscription(
  native: AppleSpeechModule,
  locales: readonly string[],
  { signal }: VoiceTranscriptionOptions,
): Promise<PreparedVoiceTranscription> {
  throwIfVoiceTranscriptionAborted(signal);
  if (!native?.isAppleSpeechAvailable?.()) {
    throw new VoiceTranscriptionError({
      code: "unavailable",
      ...translatableMessage(
        msg`Voice transcription requires a supported device with ${{ platform: "iOS 26" }} or later.`,
      ),
    });
  }

  let locale = locales[0]!;
  const model = prepareLocales(native, locales, signal).then((supported) => {
    locale = supported;
  });
  // Recorder setup can fail before either consumer observes the model.
  void model.catch(() => {});

  async function ready(signal: AbortSignal) {
    throwIfVoiceTranscriptionAborted(signal);
    const cancelled = Promise.withResolvers<void>();
    const cancel = () => cancelled.resolve();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await Promise.race([model, cancelled.promise]);
      throwIfVoiceTranscriptionAborted(signal);
      return locale;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
  return {
    get locale() {
      return locale;
    },
    start: async (_uri, { signal }) => {
      await ready(signal);
      return null;
    },
    transcribe: async (uri, options) =>
      transcribeVoiceRecording(native, uri, await ready(options.signal), options),
  };
}

async function prepareLocales(
  native: AppleSpeechModule,
  locales: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  throwIfVoiceTranscriptionAborted(signal);
  // Read on every dictation, because the user can switch keyboards between two of them.
  const keyboard = await native.keyboardLanguage?.().catch(() => null);
  throwIfVoiceTranscriptionAborted(signal);
  let failure: VoiceTranscriptionError | undefined;
  for (const [index, locale] of onDeviceDictationLocales(keyboard, locales).entries()) {
    try {
      return await prepareLocale(native, locale, signal);
    } catch (error) {
      throwIfVoiceTranscriptionAborted(signal);
      if (!isVoiceTranscriptionError(error)) throw error;
      // A keyboard model that fails to download must not block a device language that is ready.
      const fromKeyboard = Boolean(keyboard) && index === 0;
      if (!fromKeyboard && error.code !== "unsupported-locale") throw error;
      if (failure?.code !== "preparation-failed") failure = error;
    }
  }
  throw failure!;
}

async function prepareLocale(
  native: AppleSpeechModule,
  locale: string,
  signal: AbortSignal,
): Promise<string> {
  let supportedLocale: string | null;
  try {
    supportedLocale = await native.prepareAppleSpeech(locale);
  } catch (error) {
    throwIfVoiceTranscriptionAborted(signal);
    throw wrapError(
      "preparation-failed",
      msg("Voice transcription could not prepare this language."),
      error,
    );
  }
  throwIfVoiceTranscriptionAborted(signal);
  if (supportedLocale === null) {
    throw new VoiceTranscriptionError({
      code: "unsupported-locale",
      ...translatableMessage(msg("Voice transcription does not support any of your languages.")),
    });
  }
  return supportedLocale;
}

async function transcribeVoiceRecording(
  native: AppleSpeechModule,
  uri: string,
  locale: string,
  { signal }: VoiceTranscriptionOptions,
): Promise<string> {
  try {
    throwIfVoiceTranscriptionAborted(signal);
    const text = await native.transcribeWithAppleSpeech(uri, locale);
    throwIfVoiceTranscriptionAborted(signal);
    return text;
  } catch (error) {
    throwIfVoiceTranscriptionAborted(signal);
    throw wrapError("transcription-failed", msg("Voice transcription failed."), error);
  }
}
