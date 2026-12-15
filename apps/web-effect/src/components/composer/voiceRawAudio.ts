import { encodeSpeechWav, voiceMessageDuration } from "@t3tools/shared/speech";

/** apps/web's raw audio hint toast; App offers Voice settings on it. */
export const RAW_AUDIO_HINT_TOAST_ID = "composer-voice-raw-audio-hint";

/** apps/web's recordingFile: the recorder's 16 kHz mono Float32 samples as a WAV attachment. */
export const recordingFile = (samples: Uint8Array, now: number) => {
  const copy = samples.slice();
  const pcm = new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
  return new File([encodeSpeechWav(pcm)], `recording-${now}.wav`, { type: "audio/wav" });
};

/** A recorder WAV, which apps/web's composer names "Voice" with its length. */
export const voiceRecordingSeconds = (file: {
  readonly name: string;
  readonly mimeType?: string | undefined;
  readonly sizeBytes: number;
}) => voiceMessageDuration(file);
