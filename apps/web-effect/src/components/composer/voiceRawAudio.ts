import { encodeSpeechWav, voiceMessageDuration } from "@t3tools/shared/speech";

/** apps/web's raw audio hint toast; App offers Voice settings on it. */
export const RAW_AUDIO_HINT_TOAST_ID = "composer-voice-raw-audio-hint";

/** apps/web's waveformBars: how many bars a voice note draws. */
export const VOICE_WAVEFORM_BARS = 36;

// Only the peaks ride through the draft → upload → sent handoff, never the audio, as apps/web's.
const recordedPeaks = new Map<string, ReadonlyArray<number>>();

/** The peaks of a recording made on this page, by its file name. */
export const cachedVoicePeaks = (name: string) => recordedPeaks.get(name);

/** apps/web's recordingPeaks: each bar's share of the loudest bar's energy, of a 16-bit WAV. */
export const voicePeaks = (wav: Uint8Array): ReadonlyArray<number> => {
  if (wav.byteLength <= 44 || wav.byteLength % 2 !== 0) return [];
  const aligned = wav.byteOffset % 2 === 0 ? wav : wav.slice();
  const samples = new Int16Array(
    aligned.buffer,
    aligned.byteOffset + 44,
    (wav.byteLength - 44) / 2,
  );
  const values = Array.from({ length: VOICE_WAVEFORM_BARS }, (_, bar) => {
    const end = Math.floor(((bar + 1) * samples.length) / VOICE_WAVEFORM_BARS);
    let energy = 0;
    for (let i = Math.floor((bar * samples.length) / VOICE_WAVEFORM_BARS); i < end; i++) {
      energy += (samples[i] ?? 0) ** 2;
    }
    return energy;
  });
  const max = Math.max(1, ...values);
  return values.map((energy) => Math.sqrt(energy / max));
};

/** apps/web's recordingFile: the recorder's 16 kHz mono Float32 samples as a WAV attachment. */
export const recordingFile = (samples: Uint8Array, now: number) => {
  const copy = samples.slice();
  const pcm = new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
  const wav = encodeSpeechWav(pcm);
  const name = `recording-${now}.wav`;
  recordedPeaks.set(name, voicePeaks(wav));
  if (recordedPeaks.size > 64) {
    const oldest = recordedPeaks.keys().next();
    if (oldest.done !== true) recordedPeaks.delete(oldest.value);
  }
  return new File([wav], name, { type: "audio/wav" });
};

/** A recorder WAV, which apps/web's composer names "Voice" with its length. */
export const voiceRecordingSeconds = (file: {
  readonly name: string;
  readonly mimeType?: string | undefined;
  readonly sizeBytes: number;
}) => voiceMessageDuration(file);
