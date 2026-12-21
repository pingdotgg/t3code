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
  let context: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;
  let boundTrack: MediaStreamTrack | null = null;
  let level = 0;
  const samples = new Float32Array(SAMPLES);
  const stop = () => {
    clearInterval(timer);
    source?.disconnect();
    source = null;
    analyser = null;
    boundTrack = null;
    if (context) {
      const current = context;
      context = null;
      void current.close();
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        if (track.readyState !== "ended") track.stop();
      }
      stream = null;
    }
  };
  const tick = () => {
    if (audio.paused) {
      if (level) listener((level = 0));
      return;
    }
    let activeAnalyser: AnalyserNode | null = null;
    try {
      // Capture once: repeated calls while loading allocate extra streams and tracks.
      stream ??= capture.call(audio);
      // Replacing audio.src appends a new live track while leaving the old one in place.
      const track = stream.getAudioTracks().findLast((entry) => entry.readyState === "live");
      if (track) {
        if (track !== boundTrack) {
          source?.disconnect();
          source = null;
          if (boundTrack && boundTrack.readyState !== "ended") boundTrack.stop();
          boundTrack = null;
          if (!context || !analyser) {
            context = new AudioContext();
            analyser = context.createAnalyser();
            analyser.fftSize = SAMPLES;
          }
          source = context.createMediaStreamSource(new MediaStream([track]));
          source.connect(analyser);
          boundTrack = track;
        }
        activeAnalyser = analyser;
      }
    } catch (error) {
      stop();
      throw error;
    }
    if (!activeAnalyser) {
      if (level) listener((level = 0));
      return;
    }
    activeAnalyser.getFloatTimeDomainData(samples);
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    level = smoothReadAloudLevel(level, readAloudLevel(energy / samples.length));
    listener(level);
  };
  const timer = setInterval(tick, READ_ALOUD_LEVEL_INTERVAL_MS);
  return stop;
}
