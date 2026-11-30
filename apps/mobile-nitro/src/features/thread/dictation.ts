import {
  VOICE_RECORDING_LIMIT_SECONDS,
  VoiceInputController,
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type PreparedVoiceTranscription,
  type VoiceDraftSnapshot,
  type VoiceInputState,
  type VoiceRecorder,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import { T3Voice } from "app-t3voice";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { m as mNow } from "../../i18n/messages.ts";

const LEVEL_COUNT = 24;
const METERING_INTERVAL_MS = 80;
const NOISE_FLOOR_DECIBELS = -60;
const SILENT = Array<number>(LEVEL_COUNT).fill(0);
const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

let native: T3Voice | undefined;
const voice = () => (native ??= new T3Voice());

/** Decibels to 0–1 above a -60 dB floor, the curve apps/mobile meters with. */
function level(decibels: number): number {
  if (!Number.isFinite(decibels) || decibels <= NOISE_FLOOR_DECIBELS) return 0;
  if (decibels >= 0) return 1;
  const floor = 10 ** (NOISE_FLOOR_DECIBELS / 20);
  return Math.sqrt((10 ** (decibels / 20) - floor) / (1 - floor));
}

const recorder: VoiceRecorder & { uri: string | null } = {
  uri: null,
  async prepareToRecordAsync() {
    recorder.uri = await voice().prepareRecording();
  },
  record({ forDuration }) {
    voice().startRecording(forDuration);
  },
  stop: () => voice().stopRecording(),
};

/** The first of the user's languages Apple's on-device model supports, as apps/mobile picks it. */
async function prepareLocale(signal: AbortSignal): Promise<string> {
  for (const locale of voice().preferredLocales()) {
    let supported: string | undefined;
    try {
      supported = await voice().prepareAppleSpeech(locale);
    } catch (cause) {
      throwIfVoiceTranscriptionAborted(signal);
      throw new VoiceTranscriptionError({
        code: "preparation-failed",
        message: mNow(msg("Voice transcription could not prepare this language.")),
        cause,
      });
    }
    throwIfVoiceTranscriptionAborted(signal);
    if (supported !== undefined) return supported;
  }
  throw new VoiceTranscriptionError({
    code: "unsupported-locale",
    message: mNow(msg("Voice transcription does not support any of your languages.")),
  });
}

const appleTranscriber: VoiceTranscriber = {
  async prepare({ signal }): Promise<PreparedVoiceTranscription> {
    throwIfVoiceTranscriptionAborted(signal);
    if (!voice().isAppleSpeechAvailable()) {
      throw new VoiceTranscriptionError({
        code: "unavailable",
        message: mNow(
          msg("Voice transcription requires a supported device with {platform} or later.", {
            platform: "iOS 26",
          }),
        ),
      });
    }
    // The model downloads while recording; transcription waits for it.
    let locale = "auto";
    const model = prepareLocale(signal).then((supported) => (locale = supported));
    void model.catch(() => {});
    return {
      get locale() {
        return locale;
      },
      start: async () => {
        await model;
        return null;
      },
      transcribe: async (path, { signal: transcribeSignal }) => {
        const resolved = await model;
        try {
          const text = await voice().transcribeWithAppleSpeech(path, resolved);
          throwIfVoiceTranscriptionAborted(transcribeSignal);
          return text;
        } catch (cause) {
          throwIfVoiceTranscriptionAborted(transcribeSignal);
          if (isVoiceTranscriptionError(cause)) throw cause;
          throw new VoiceTranscriptionError({
            code: "transcription-failed",
            message: mNow(msg("Voice transcription failed.")),
            cause,
          });
        }
      },
    };
  },
};

export type Dictation = {
  readonly state: VoiceInputState;
  readonly elapsedSeconds: number;
  readonly levels: ReadonlyArray<number>;
  readonly start: () => void;
  readonly stop: () => void;
  readonly cancel: () => void;
};

/**
 * Dictation into one draft, run by client-runtime's VoiceInputController like apps/mobile's:
 * record, transcribe on device, then insert the text at the selection captured at start.
 */
export function useDictation(draft: {
  readonly read: () => VoiceDraftSnapshot;
  readonly commit: (text: string) => void;
}): Dictation {
  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    draftRef.current = draft;
  });
  const [state, setState] = useState<VoiceInputState>({
    phase: "idle",
    error: null,
    errorAction: null,
  });
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [levels, setLevels] = useState<ReadonlyArray<number>>(SILENT);
  const controllerRef = useRef<VoiceInputController | null>(null);
  // Created on the first tap, so a composer that never dictates never touches the microphone.
  const controller = () =>
    (controllerRef.current ??= new VoiceInputController({
      recorder,
      getTranscriber: () => appleTranscriber,
      requestPermission: async () => {
        const current = voice().microphonePermission();
        if (current === "granted") return { granted: true, canAskAgain: true };
        if (current === "denied") return { granted: false, canAskAgain: false };
        return { granted: await voice().requestMicrophonePermission(), canAskAgain: false };
      },
      configureRecording: async () => {},
      releaseRecording: () => voice().releaseRecording(),
      deleteRecording: (path) => voice().deleteRecording(path),
      readDraft: () => draftRef.current.read(),
      commitDraft: (text) => draftRef.current.commit(text),
      onStateChange: setState,
    }));

  // Meters the native recorder while it captures.
  useEffect(() => {
    if (state.phase !== "recording") return;
    const timer = setInterval(() => {
      const sample = voice().sampleRecording();
      if (sample === undefined) {
        // The recorder stops itself at the limit; the controller then transcribes what it has.
        void controllerRef.current?.handleRecorderStatus({
          isFinished: true,
          hasError: false,
          error: null,
          url: recorder.uri,
        });
        return;
      }
      setLevels((current) => [...current.slice(1), level(sample.metering)]);
      setElapsedSeconds(
        Math.min(VOICE_RECORDING_LIMIT_SECONDS, Math.floor(sample.durationMillis / 1000)),
      );
    }, METERING_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [state.phase]);

  // Releases the microphone when the composer unmounts.
  useEffect(() => () => controllerRef.current?.dispose(), []);

  return {
    state,
    elapsedSeconds,
    levels,
    start: () => {
      setLevels(SILENT);
      setElapsedSeconds(0);
      void controller().start();
    },
    stop: () => void controllerRef.current?.stop(),
    cancel: () => controllerRef.current?.cancel(),
  };
}
