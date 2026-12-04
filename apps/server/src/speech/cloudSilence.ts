const SAMPLE_RATE = 16_000;
const FRAME_SAMPLES = 320; // 20 ms
const PRE_PAD_FRAMES = 10; // 200 ms
const POST_PAD_FRAMES = 13; // 260 ms; with the lead-in this bridges pauses up to ~460 ms
const MIN_VOICED_RUN_FRAMES = 2; // A lone 20 ms frame is a click unless it is very loud.
const CROSSFADE_SAMPLES = 80; // 5 ms
const MIN_SPEECH_RMS = 0.003; // ~-50 dBFS

function percentile(sorted: Float64Array, p: number): number {
  return sorted[Math.floor((sorted.length - 1) * p)]!;
}

/**
 * Drops silent spans from 16 kHz mono PCM before a cloud upload. Clips under a second are
 * returned as they are; a recording with no speech returns empty audio.
 */
export function trimCloudSpeechSilence(samples: Float32Array): Float32Array {
  if (samples.length < SAMPLE_RATE) return samples;

  const frameCount = Math.ceil(samples.length / FRAME_SAMPLES);
  const rms = new Float64Array(frameCount);
  for (let frame = 0; frame < frameCount; frame++) {
    const start = frame * FRAME_SAMPLES;
    const end = Math.min(samples.length, start + FRAME_SAMPLES);
    let sum = 0;
    for (let i = start; i < end; i++) sum += samples[i]! * samples[i]!;
    rms[frame] = Math.sqrt(sum / (end - start));
  }

  const sorted = rms.toSorted();
  if (sorted[frameCount - 1]! < MIN_SPEECH_RMS) return new Float32Array(0);
  // Relative to the room's noise, never to the loudest frame: a single cough or desk knock
  // must not lift the threshold above quiet speech. The 95th-percentile cap keeps
  // speech-dominated recordings from treating their own quiet syllables as noise.
  const threshold = Math.max(
    MIN_SPEECH_RMS,
    Math.min(percentile(sorted, 0.12) * 2.5, percentile(sorted, 0.95) * 0.5),
  );

  const keep = new Uint8Array(frameCount);
  let run = 0;
  for (let frame = 0; frame < frameCount; frame++) {
    const value = rms[frame]!;
    run = value >= threshold ? run + 1 : 0;
    if (run < MIN_VOICED_RUN_FRAMES && value < threshold * 2.5) continue;
    const from = Math.max(0, frame - Math.max(run - 1, 0) - PRE_PAD_FRAMES);
    keep.fill(1, from, Math.min(frameCount, frame + POST_PAD_FRAMES + 1));
  }

  const segments: Array<[start: number, end: number]> = [];
  for (let frame = 0; frame < frameCount; frame++) {
    if (!keep[frame]) continue;
    const start = frame;
    while (frame < frameCount && keep[frame]) frame++;
    segments.push([start * FRAME_SAMPLES, Math.min(samples.length, frame * FRAME_SAMPLES)]);
  }
  if (segments.length === 0) return new Float32Array(0);
  if (segments.length === 1 && segments[0]![0] === 0 && segments[0]![1] === samples.length)
    return samples;

  // Overlap each splice with a short linear crossfade so cuts do not click.
  const fades = segments.map(([start, end], index) =>
    index === 0
      ? 0
      : Math.min(
          CROSSFADE_SAMPLES,
          Math.floor((segments[index - 1]![1] - segments[index - 1]![0]) / 2),
          Math.floor((end - start) / 2),
        ),
  );
  const output = new Float32Array(
    segments.reduce((total, [start, end], index) => total + end - start - fades[index]!, 0),
  );
  let writeAt = 0;
  segments.forEach(([start, end], index) => {
    const slice = samples.subarray(start, end);
    const fade = fades[index]!;
    for (let k = 0; k < fade; k++) {
      const alpha = (k + 1) / (fade + 1);
      const at = writeAt - fade + k;
      output[at] = output[at]! * (1 - alpha) + slice[k]! * alpha;
    }
    output.set(slice.subarray(fade), writeAt);
    writeAt += slice.length - fade;
  });
  return output;
}
