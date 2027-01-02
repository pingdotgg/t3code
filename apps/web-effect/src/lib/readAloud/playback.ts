import {
  appleSystemSpeechRate,
  createSystemSpeech,
  isAppleWebKit,
  type PlaybackClock,
  type SpeechPlayback,
  type SpokenWord,
} from "@t3tools/client-runtime/read-aloud";
import {
  READ_ALOUD_LEVEL_INTERVAL_MS,
  readAloudLevel,
  smoothReadAloudLevel,
} from "@t3tools/shared/read-aloud";

import { type CapturableAudio, canCapturePlayback, speechAudio } from "./speechAudio.ts";

// Chromium starts loading the voices when they are first asked for, and returns none until then.
// A computer without voices never reports any, so the wait is bounded.
async function loadSystemVoices() {
  if (speechSynthesis.getVoices().length > 0) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      speechSynthesis.removeEventListener("voiceschanged", check);
      resolve();
    };
    const check = () => {
      if (speechSynthesis.getVoices().length > 0) finish();
    };
    const timer = setTimeout(finish, 2_000);
    speechSynthesis.addEventListener("voiceschanged", check);
  });
}

/** apps/web's system voices: the browser's speech synthesis, highlighted by its word boundaries. */
// Chromium's Linux speech engine stays silent after a cancel while paused, fails when a piece ends
// while paused, and skips the rest of the piece on resume. There a pause cancels the speech instead,
// and playing speaks again from the current position (apps/web's readAloud).
const pausesByCancelling = () => /Linux(?!; Android)/.test(navigator.userAgent);

export async function systemPlayback(
  text: string,
  voice: string,
  speed: number,
  language: string,
  signal?: AbortSignal,
): Promise<SpeechPlayback> {
  if (!("speechSynthesis" in window))
    throw new Error("System voices are not available in this browser.");
  if (voice) await loadSystemVoices();
  signal?.throwIfAborted();
  const systemVoice = speechSynthesis.getVoices().find((entry) => entry.voiceURI === voice) ?? null;
  // Chrome drops the events of an utterance nothing refers to.
  const utterances: SpeechSynthesisUtterance[] = [];
  const speech = createSystemSpeech({
    text,
    voice: JSON.stringify([voice, language]),
    speakPiece: (piece, { onWord, onDone, onError }) => {
      const utterance = new SpeechSynthesisUtterance(piece);
      utterance.rate = isAppleWebKit(navigator.userAgent) ? appleSystemSpeechRate(speed) : speed;
      if (language !== "auto") utterance.lang = language;
      utterance.voice = systemVoice;
      utterance.onend = onDone;
      utterance.onerror = () =>
        onError(new Error("The system voice could not read this response."));
      // Some voices, such as Chrome's network voices, send no boundaries; those read unhighlighted.
      utterance.onboundary = (event) => {
        if (event.name === "word") onWord(event.charIndex);
      };
      utterances.push(utterance);
      speechSynthesis.speak(utterance);
    },
  });
  const silence = () => {
    speech.interrupt();
    speechSynthesis.cancel();
    utterances.length = 0;
  };
  let started = false;
  return {
    play: async () => {
      speechSynthesis.resume();
      if (started) return;
      started = true;
      speech.speak();
    },
    pause: () => {
      if (!pausesByCancelling()) {
        speechSynthesis.pause();
        return;
      }
      silence();
      started = false;
    },
    stop: () => {
      silence();
      speech.finish();
    },
    finished: speech.finished,
    position: speech.position,
    words: speech.words,
  };
}

/** What `createEnvironmentReadAloud().start` resolves with. */
interface EnvironmentSpeech {
  readonly url: string;
  readonly rate: (speed: number) => number;
  readonly urlAt: (seconds: number) => string;
  readonly timedWords: (
    clock: () => PlaybackClock,
    levels: boolean,
  ) => {
    readonly subscribe: (listener: (word: SpokenWord | null) => void) => () => void;
    readonly refresh: () => void;
    readonly followLevels: (listener: (level: number) => void) => () => void;
    readonly secondsAt: (at: number) => number | undefined;
    readonly stop: () => void;
  };
}

// Each one moves the media clock or starts or stops it.
const CLOCK_EVENTS = ["play", "playing", "pause", "seeked", "ratechange", "waiting"] as const;

/** apps/web's environment playback: the environment's live MP3 stream in an audio element. */
export function audioPlayback(speech: EnvironmentSpeech, speed: number): SpeechPlayback {
  const audio = speechAudio();
  // CORS mode, like the environment's API requests, so the waveform can read what plays.
  audio.crossOrigin = "anonymous";
  audio.src = speech.url;
  audio.defaultPlaybackRate = audio.playbackRate = speech.rate(speed);
  // Where in the speech the element's audio starts, once a seek opened it again.
  let opensAt = 0;
  let done: () => void = () => {};
  const finished = new Promise<void>((resolve, reject) => {
    done = resolve;
    audio.onended = done;
    audio.onerror = () => reject(new Error("Could not play the generated speech."));
  });
  let timed: ReturnType<EnvironmentSpeech["timedWords"]> | null = null;
  // Safari cannot capture the audio element's output, so the meter follows the loudness the
  // environment measured instead.
  const measured = !canCapturePlayback(audio);
  const timedWords = () => {
    if (timed) return timed;
    const created = speech.timedWords(
      () => ({
        seconds: opensAt + audio.currentTime,
        rate: audio.playbackRate,
        playing: !audio.paused,
      }),
      measured,
    );
    for (const type of CLOCK_EVENTS) audio.addEventListener(type, created.refresh);
    return (timed = created);
  };
  return {
    play: () => audio.play(),
    pause: () => audio.pause(),
    stop: () => {
      if (timed) for (const type of CLOCK_EVENTS) audio.removeEventListener(type, timed.refresh);
      timed?.stop();
      done();
      // A later reading took the shared element over; it is not this one's to stop.
      if (audio.onended !== done) return;
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    },
    finished,
    words: (listener) => timedWords().subscribe(listener),
    seek: (at) => {
      const seconds = timed?.secondsAt(at);
      if (seconds === undefined) return false;
      if (seekable(audio, seconds - opensAt)) audio.currentTime = seconds - opensAt;
      else {
        // A live stream ignores seeks beyond what the browser can seek; the environment opens
        // the audio there instead.
        const playing = !audio.paused;
        opensAt = seconds;
        audio.src = speech.urlAt(seconds);
        if (playing) void audio.play().catch(() => {});
      }
      timed?.refresh();
      return true;
    },
    setSpeed: (next) => {
      audio.defaultPlaybackRate = audio.playbackRate = speech.rate(next);
      timed?.refresh();
    },
    levels: (listener) =>
      measured ? timedWords().followLevels(listener) : playbackLevels(audio, listener),
  };
}

function seekable(audio: HTMLAudioElement, seconds: number) {
  for (let index = 0; index < audio.seekable.length; index++)
    if (audio.seekable.start(index) <= seconds && seconds <= audio.seekable.end(index)) return true;
  return false;
}

const SAMPLES = 1024;

/**
 * How loud `audio` plays, read from a captured copy of its output so playback never depends on
 * Web Audio. Browsers without `captureStream`, such as Safari, report nothing.
 */
function playbackLevels(audio: CapturableAudio, listener: (level: number) => void) {
  const capture = audio.captureStream;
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
