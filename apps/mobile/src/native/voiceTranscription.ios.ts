import * as Schema from "effect/Schema";
import { requireOptionalNativeModule } from "expo";
import { getNativeLocales, msg } from "gt-react-native";
import { translatableMessage } from "@t3tools/client-runtime/errors";

import {
  prepareAppleDictationLocale,
  waitForAppleDictationLocale,
  type AppleDictationLocale,
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type PreparedVoiceTranscription,
  type VoiceTranscriber,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";

interface AppleSpeechModule {
  isAppleSpeechAvailable?: () => boolean;
  prepareAppleSpeech: (locale: string) => Promise<string | null>;
  transcribeWithAppleSpeech: (uri: string, locale: string) => Promise<string>;
}

const native = requireOptionalNativeModule<AppleSpeechModule>("T3VoiceTranscription");
const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

export async function getLocalVoiceTranscriber(): Promise<VoiceTranscriber | null> {
  // Availability is a device and OS check; which languages have a model only `prepare` knows.
  if (!native?.isAppleSpeechAvailable?.()) return null;
  const locales = [
    ...new Set([...getNativeLocales(), Intl.DateTimeFormat().resolvedOptions().locale]),
  ];
  return {
    prepare: (options) =>
      prepareVoiceTranscription(native, locales, options.appleLocale ?? null, options),
  };
}

async function prepareVoiceTranscription(
  native: AppleSpeechModule,
  locales: readonly string[],
  selected: AppleDictationLocale | null,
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

  let locale = selected ?? locales[0]!;
  const model = prepareAppleDictationLocale(
    selected,
    locales,
    (candidate) => native.prepareAppleSpeech(candidate),
    signal,
  ).then((supported) => {
    locale = supported;
    return supported;
  });
  // Recorder setup can fail before either consumer observes the model.
  void model.catch(() => {});

  return {
    get locale() {
      return locale;
    },
    start: async (_uri, { signal }) => {
      await waitForAppleDictationLocale(model, signal);
      return null;
    },
    transcribe: async (uri, options) =>
      transcribeVoiceRecording(
        native,
        uri,
        await waitForAppleDictationLocale(model, options.signal),
        options,
      ),
  };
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
    if (isVoiceTranscriptionError(error)) throw error;
    throw new VoiceTranscriptionError({
      code: "transcription-failed",
      ...translatableMessage(msg("Voice transcription failed.")),
      cause: error,
    });
  }
}
