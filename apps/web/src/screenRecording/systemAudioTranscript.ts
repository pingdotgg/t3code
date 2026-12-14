import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { transcribeCloudPcm, transcribeEnvironmentPcm } from "@t3tools/client-runtime/voice-input";
import type {
  CloudSpeechModelId,
  CloudSpeechProvider,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import { encodeSpeechPcm16 } from "@t3tools/shared/speech";

import { runEnvironmentSpeech } from "~/speech/runEnvironmentSpeech";
import { bindAudioGrant } from "~/speech/voiceConsent";

/** Below this peak, the system track held no sound worth sending. */
const SILENCE_PEAK = 1e-3;

export interface SystemAudioDestination {
  readonly prepared: PreparedConnection;
  readonly grantId: string;
  readonly cloudProvider?: CloudSpeechProvider | undefined;
  readonly cloudModel?: CloudSpeechModelId | undefined;
}

/**
 * Transcribes what the computer played during a recording through the user's dictation
 * destination, under the same consent grant. It is a batch request of its own: the speech never
 * enters the microphone transcript, dictation cleanup, or the draft text.
 * Resolves to "" when the track was silent.
 */
export async function transcribeSystemAudio(input: {
  readonly destination: SystemAudioDestination;
  readonly pcm: Float32Array;
  readonly options: Pick<
    SpeechTranscriptionOptions,
    "speechLanguage" | "speechTranslateToEnglish" | "speechCustomWords"
  >;
  readonly signal: AbortSignal;
}): Promise<string> {
  if (!input.pcm.some((sample) => Math.abs(sample) > SILENCE_PEAK)) return "";
  const { destination } = input;
  const canSend = bindAudioGrant(destination.grantId);
  const options: SpeechTranscriptionOptions = {
    ...input.options,
    // Quoted playback is evidence; keep it as spoken.
    speechRemoveFillerWords: false,
    speechSilenceFiltering: true,
  };
  const pcm = { s16le: encodeSpeechPcm16(input.pcm) };
  const result = await runEnvironmentSpeech(
    destination.cloudProvider
      ? transcribeCloudPcm(
          destination.prepared,
          destination.cloudProvider,
          pcm,
          options,
          canSend,
          destination.cloudModel,
        )
      : transcribeEnvironmentPcm(destination.prepared, pcm, options, canSend),
    { signal: input.signal },
  );
  return result.text.trim();
}

export function systemAudioTranscriptFile(input: {
  readonly clipName: string;
  readonly text: string;
}): File {
  const base = input.clipName.replace(/\.[^.]+$/, "");
  const body = [
    `System audio transcript for ${input.clipName}`,
    "Speech the computer played during the recording, transcribed apart from the user's dictation.",
    "",
    input.text,
    "",
  ].join("\n");
  return new File([body], `${base}-system-audio.txt`, { type: "text/plain" });
}
