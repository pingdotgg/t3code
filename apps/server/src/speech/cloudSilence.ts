const SAMPLE_RATE = 16_000;
const FRAME_SAMPLES = 320; // 20 ms at 16 kHz
const MIN_TRIM_SAMPLES = SAMPLE_RATE; // Keep short clips (< 1 s) verbatim.
const PRE_PAD_FRAMES = 10; // 200 ms lead-in before voiced onset
const POST_PAD_FRAMES = 13; // 260 ms tail after voiced offset (bridges gaps <= ~460 ms)
const MIN_VOICED_RUN_FRAMES = 2; // 40 ms minimum voiced run to reject isolated 1-frame mic clicks
const CROSSFADE_SAMPLES = 80; // 5 ms linear crossfade at trimmed splice boundaries
const MIN_SPEECH_RMS = 0.003; // ~-50 dBFS absolute silence floor

function frameRms(samples: Float32Array, start: number, end: number): number {
  let sum = 0;
  for (let i = start; i < end; i++) {
    const sample = samples[i]!;
    sum += sample * sample;
  }
  return Math.sqrt(sum / Math.max(1, end - start));
}

function percentile(sorted: readonly number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[index]!;
}

/**
 * Strips sustained silent spans from 16 kHz mono PCM before cloud STT upload.
 * Keeps < 1 s clips verbatim; returns empty audio for >= 1 s of pure silence.
 */
export function trimCloudSpeechSilence(samples: Float32Array): Float32Array {
  if (samples.length < MIN_TRIM_SAMPLES) return samples;

  const frameCount = Math.ceil(samples.length / FRAME_SAMPLES);
  const rms = new Float64Array(frameCount);
  let maxRms = 0;
  for (let frame = 0; frame < frameCount; frame++) {
    const start = frame * FRAME_SAMPLES;
    const end = Math.min(samples.length, start + FRAME_SAMPLES);
    const value = frameRms(samples, start, end);
    rms[frame] = value;
    if (value > maxRms) maxRms = value;
  }

  if (maxRms < MIN_SPEECH_RMS) return new Float32Array(0);

  const sorted = Array.from(rms).sort((a, b) => a - b);
  const noiseFloor = percentile(sorted, 0.12);
  const speechLevel = Math.max(percentile(sorted, 0.95), maxRms * 0.5);
  const threshold = Math.min(
    speechLevel * 0.5,
    Math.max(MIN_SPEECH_RMS, noiseFloor * 2.5, speechLevel * 0.08),
  );

  // Mark frames above threshold, ignoring isolated single-frame transients unless very loud.
  const voiced = new Uint8Array(frameCount);
  let run = 0;
  for (let frame = 0; frame < frameCount; frame++) {
    const value = rms[frame]!;
    if (value >= threshold) {
      run += 1;
      if (run === MIN_VOICED_RUN_FRAMES) {
        for (let k = frame - MIN_VOICED_RUN_FRAMES + 1; k <= frame; k++) voiced[k] = 1;
      } else if (run > MIN_VOICED_RUN_FRAMES) {
        voiced[frame] = 1;
      } else if (value >= threshold * 2.5) {
        voiced[frame] = 1;
      }
    } else {
      run = 0;
    }
  }

  const keep = new Uint8Array(frameCount);
  let hasKept = false;
  for (let frame = 0; frame < frameCount; frame++) {
    if (!voiced[frame]) continue;
    hasKept = true;
    const from = Math.max(0, frame - PRE_PAD_FRAMES);
    const to = Math.min(frameCount - 1, frame + POST_PAD_FRAMES);
    for (let k = from; k <= to; k++) keep[k] = 1;
  }

  if (!hasKept) return new Float32Array(0);

  const segments: Array<{ start: number; end: number }> = [];
  let segStart = -1;
  for (let frame = 0; frame < frameCount; frame++) {
    if (keep[frame]) {
      if (segStart === -1) segStart = frame * FRAME_SAMPLES;
    } else if (segStart !== -1) {
      segments.push({ start: segStart, end: Math.min(samples.length, frame * FRAME_SAMPLES) });
      segStart = -1;
    }
  }
  if (segStart !== -1) {
    segments.push({ start: segStart, end: samples.length });
  }

  if (segments.length === 1 && segments[0]!.start === 0 && segments[0]!.end === samples.length) {
    return samples;
  }

  // Overlap-crossfade consecutive segments across cut boundaries to prevent audible clicks.
  let totalSamples = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const segLen = seg.end - seg.start;
    if (i === 0) {
      totalSamples += segLen;
    } else {
      const prev = segments[i - 1]!;
      const fade = Math.min(
        CROSSFADE_SAMPLES,
        Math.floor((prev.end - prev.start) / 2),
        Math.floor(segLen / 2),
      );
      totalSamples += segLen - fade;
    }
  }

  const output = new Float32Array(totalSamples);
  let writeAt = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const slice = samples.subarray(seg.start, seg.end);
    if (i === 0) {
      output.set(slice, 0);
      writeAt = slice.length;
      continue;
    }
    const prev = segments[i - 1]!;
    const fade = Math.min(
      CROSSFADE_SAMPLES,
      Math.floor((prev.end - prev.start) / 2),
      Math.floor(slice.length / 2),
    );
    const blendStart = writeAt - fade;
    for (let k = 0; k < fade; k++) {
      const alpha = (k + 1) / (fade + 1);
      output[blendStart + k] = output[blendStart + k]! * (1 - alpha) + slice[k]! * alpha;
    }
    output.set(slice.subarray(fade), writeAt);
    writeAt += slice.length - fade;
  }

  return output;
}
