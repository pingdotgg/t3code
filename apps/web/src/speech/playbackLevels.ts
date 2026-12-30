import {
  READ_ALOUD_LEVEL_INTERVAL_MS,
  readAloudLevel,
  smoothReadAloudLevel,
} from "@t3tools/shared/read-aloud";

const SAMPLES = 1024;

type CapturableAudio = HTMLAudioElement & { captureStream?: () => MediaStream };

/** Whether `audio`'s output can be captured to measure; Safari's cannot. */
export const canCapturePlayback = (audio: HTMLAudioElement) =>
  typeof (audio as CapturableAudio).captureStream === "function";

/**
 * How loud `audio` plays, read from a captured copy of its output so playback never depends on
 * Web Audio. Browsers without `captureStream`, such as Safari, report nothing.
 */
export function playbackLevels(audio: HTMLAudioElement, listener: (level: number) => void) {
  const capture = (audio as CapturableAudio).captureStream;
  if (!capture) return () => {};
  let stream: MediaStream | null = null;
  let meter: { context: AudioContext; analyser: AnalyserNode } | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let bound: MediaStreamTrack | null = null;
  let level = 0;
  const samples = new Float32Array(SAMPLES);
  const stop = () => {
    clearInterval(timer);
    source?.disconnect();
    void meter?.context.close();
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream = meter = source = bound = null;
  };
  const analyserFor = (track: MediaStreamTrack) => {
    if (!meter) {
      const context = new AudioContext();
      meter = { context, analyser: context.createAnalyser() };
      meter.analyser.fftSize = SAMPLES;
    }
    if (track !== bound) {
      source?.disconnect();
      bound?.stop();
      source = meter.context.createMediaStreamSource(new MediaStream([track]));
      source.connect(meter.analyser);
      bound = track;
    }
    return meter.analyser;
  };
  const tick = () => {
    if (audio.paused) {
      if (level) listener((level = 0));
      return;
    }
    let analyser: AnalyserNode | null = null;
    try {
      // Capturing again on every tick would leak a stream per call; replacing `audio.src` adds a
      // new live track to this one and leaves the old track live but silent.
      stream ??= capture.call(audio);
      const track = stream.getAudioTracks().findLast((entry) => entry.readyState === "live");
      if (track) analyser = analyserFor(track);
    } catch (error) {
      stop();
      throw error;
    }
    if (!analyser) {
      if (level) listener((level = 0));
      return;
    }
    analyser.getFloatTimeDomainData(samples);
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    level = smoothReadAloudLevel(level, readAloudLevel(energy / samples.length));
    listener(level);
  };
  const timer = setInterval(tick, READ_ALOUD_LEVEL_INTERVAL_MS);
  return stop;
}
