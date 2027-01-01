import { getMessages } from "gt-react";
import { prepareReadAloudMath } from "./readAloudMath";
import {
  appleSystemSpeechRate,
  createEnvironmentReadAloud,
  createReadAloudController,
  createSystemSpeech,
  isAppleWebKit,
  type SpeechPlayback,
} from "@t3tools/client-runtime/read-aloud";
import { readPreparedConnection } from "../state/session";
import { canCapturePlayback, playbackLevels } from "./playbackLevels";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";

// Chromium starts loading the voices when they are first asked for, and returns none until then.
// A computer without voices never reports any, so the wait is bounded.
export async function loadSystemVoices() {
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

// Chromium's Linux speech engine stays silent after a cancel while paused, fails when a piece ends
// while paused, and skips the rest of the piece on resume. There a pause cancels the speech instead,
// and playing speaks again from the current position.
const pausesByCancelling = () => /Linux(?!; Android)/.test(navigator.userAgent);

async function systemPlayback(
  text: string,
  voice: string,
  speed: number,
  language: string,
  signal: AbortSignal,
): Promise<SpeechPlayback> {
  if (!("speechSynthesis" in window))
    throw new Error("System voices are not available in this browser.");
  if (voice) await loadSystemVoices();
  signal.throwIfAborted();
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

// Each one moves the media clock or starts or stops it.
const CLOCK_EVENTS = ["play", "playing", "pause", "seeked", "ratechange", "waiting"] as const;

const environmentReadAloud = createEnvironmentReadAloud({
  connection: readPreparedConnection,
  run: (effect, signal) => runEnvironmentSpeech(effect, signal && { signal }),
});

export const warmReadAloud = environmentReadAloud.warm;

// WebKit grants playback to the element touched by the gesture. Start it with one silent
// WAV sample while the click is still active, then reuse it for each generated chunk.
const SILENT_WAV =
  "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";
let speechAudio: HTMLAudioElement | undefined;

function primeAudio() {
  const audio = (speechAudio ??= new Audio());
  if (audio.onended || canCapturePlayback(audio)) return;
  audio.src = SILENT_WAV;
  void audio.play().catch(() => {});
}

/** Called in the tap that will later lead to a reading, so Safari lets that reading play. */
export function primeReadAloud() {
  primeAudio();
  if (!isAppleWebKit(navigator.userAgent) || !("speechSynthesis" in window)) return;
  if (speechSynthesis.speaking) return;
  // iPhone and iPad Safari drop speak() without any event until one call was made inside a tap.
  // The cancel keeps the empty utterance from holding up the queue.
  speechSynthesis.speak(new SpeechSynthesisUtterance(""));
  speechSynthesis.cancel();
}

export const readAloudController = createReadAloudController(
  async (text, settings, signal, from) => {
    if (settings.provider === "system")
      return systemPlayback(text, settings.voice, settings.speed, settings.language, signal);
    const speech = await environmentReadAloud.start(text, settings, signal, from);
    signal.throwIfAborted();
    const audio = (speechAudio ??= new Audio());
    // CORS mode, like the environment's API requests, so the waveform can read what plays.
    audio.crossOrigin = "anonymous";
    audio.src = speech.url;
    audio.defaultPlaybackRate = audio.playbackRate = speech.rate(settings.speed);
    // Where in the speech the element's audio starts, once a seek opened it again.
    let opensAt = 0;
    let done: () => void = () => {};
    const finished = new Promise<void>((resolve, reject) => {
      done = resolve;
      audio.onended = done;
      audio.onerror = () => reject(new Error("Could not play the generated speech."));
    });
    let timed: ReturnType<typeof speech.timedWords> | null = null;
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
      setSpeed: (speed) => {
        audio.defaultPlaybackRate = audio.playbackRate = speech.rate(speed);
        timed?.refresh();
      },
      levels: (listener) =>
        measured ? timedWords().followLevels(listener) : playbackLevels(audio, listener),
    };
  },
  getMessages,
  prepareReadAloudMath,
  { primeAudio },
);

function seekable(audio: HTMLAudioElement, seconds: number) {
  for (let index = 0; index < audio.seekable.length; index++)
    if (audio.seekable.start(index) <= seconds && seconds <= audio.seekable.end(index)) return true;
  return false;
}
