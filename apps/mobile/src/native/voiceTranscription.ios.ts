import type { SpeechCleanupStyle } from "@t3tools/contracts";
import { cleanSpeechFragments, cleanSpeechTranscript } from "@t3tools/shared/speechCleanup";
import * as Schema from "effect/Schema";
import { requireOptionalNativeModule } from "expo";
import { getNativeLocales, msg } from "gt-react-native";
import { translatableMessage } from "@t3tools/client-runtime/errors";

import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type PreparedVoiceTranscription,
  type VoiceTranscriber,
  type VoiceTranscriptionOptions,
  type VoiceTranscriptSegment,
} from "@t3tools/client-runtime/voice-input";

interface AppleSpeechModule {
  isAppleSpeechAvailable?: () => boolean;
  prepareAppleSpeech: (locale: string) => Promise<string | null>;
  transcribeWithAppleSpeech: (uri: string, locale: string) => Promise<string>;
  transcribeAppleSpeechSegments?: (
    uri: string,
    locale: string,
  ) => Promise<ReadonlyArray<VoiceTranscriptSegment>>;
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
  { signal, onSegments, cleanupStyle = "clean" }: VoiceTranscriptionOptions,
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
      transcribeVoiceRecording(
        native,
        uri,
        await ready(options.signal),
        options.signal,
        onSegments,
        cleanupStyle,
      ),
  };
}

async function prepareLocales(
  native: AppleSpeechModule,
  locales: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  throwIfVoiceTranscriptionAborted(signal);
  let unsupported: VoiceTranscriptionError | undefined;
  for (const locale of locales) {
    try {
      return await prepareLocale(native, locale, signal);
    } catch (error) {
      if (!isVoiceTranscriptionError(error) || error.code !== "unsupported-locale") throw error;
      unsupported = error;
    }
  }
  throw unsupported!;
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
  signal: AbortSignal,
  onSegments: VoiceTranscriptionOptions["onSegments"],
  style: SpeechCleanupStyle,
): Promise<string> {
  try {
    throwIfVoiceTranscriptionAborted(signal);
    if (onSegments && native.transcribeAppleSpeechSegments) {
      const raw = await native.transcribeAppleSpeechSegments(uri, locale);
      throwIfVoiceTranscriptionAborted(signal);
      const fragments = raw.map(({ text }) => text);
      const cleaned = cleanSpeechFragments(fragments, style, locale);
      const segments =
        style === "off"
          ? raw
          : raw
              .map((segment, index) => ({ ...segment, text: cleaned[index]! }))
              .filter((segment) => segment.text.length > 0);
      if (
        segments.every(
          ({ startMs, endMs }) =>
            Number.isFinite(startMs) && startMs >= 0 && Number.isFinite(endMs) && endMs > startMs,
        )
      )
        onSegments(segments);
      return cleanSpeechTranscript(fragments.join(" "), style, locale);
    }
    const text = await native.transcribeWithAppleSpeech(uri, locale);
    throwIfVoiceTranscriptionAborted(signal);
    return cleanSpeechTranscript(text, style, locale);
  } catch (error) {
    throwIfVoiceTranscriptionAborted(signal);
    throw wrapError("transcription-failed", msg("Voice transcription failed."), error);
  }
}
