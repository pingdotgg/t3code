import { getMessages } from "gt-react";
import { prepareReadAloudMath } from "./readAloudMath";
import {
  appleSystemSpeechRate,
  createEnvironmentReadAloud,
  createReadAloudController,
  isAppleWebKit,
  type SpeechPlayback,
  type SpokenWord,
} from "@t3tools/client-runtime/read-aloud";
import { spokenWordAt } from "@t3tools/shared/read-aloud";
import { readPreparedConnection } from "../state/session";
import { canCapturePlayback, playbackLevels } from "./playbackLevels";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";

function systemPlayback(
  text: string,
  voice: string,
  speed: number,
  language: string,
): SpeechPlayback {
  if (!("speechSynthesis" in window))
    throw new Error("System voices are not available in this browser.");
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = isAppleWebKit(navigator.userAgent) ? appleSystemSpeechRate(speed) : speed;
  if (language !== "auto") utterance.lang = language;
  utterance.voice = speechSynthesis.getVoices().find((entry) => entry.voiceURI === voice) ?? null;
  let done: () => void = () => {};
  let reject: (error: Error) => void = () => {};
  const finished = new Promise<void>((resolve, fail) => {
    done = resolve;
    reject = fail;
  });
  utterance.onend = done;
  utterance.onerror = () => reject(new Error("The system voice could not read this response."));
  const listeners = new Set<(word: SpokenWord | null) => void>();
  // Some voices, such as Chrome's network voices, send no boundaries; those read unhighlighted.
  utterance.onboundary = (event) => {
    if (event.name !== "word") return;
    const word = spokenWordAt(text, event.charIndex);
    for (const listener of listeners) listener(word);
  };
  let started = false;
  return {
    play: async () => {
      if (started) speechSynthesis.resume();
      else {
        started = true;
        speechSynthesis.resume();
        speechSynthesis.speak(utterance);
      }
    },
    pause: () => speechSynthesis.pause(),
    stop: () => {
      utterance.onerror = null;
      speechSynthesis.cancel();
      done();
    },
    finished,
    words: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// Each one moves the media clock or starts or stops it.
const CLOCK_EVENTS = ["play", "playing", "pause", "seeked", "ratechange", "waiting"] as const;
const STREAMED_AUDIO_MIME = "audio/mpeg";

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

export const readAloudController = createReadAloudController(
  async (text, settings, signal, from) => {
    if (settings.provider === "system")
      return systemPlayback(text, settings.voice, settings.speed, settings.language);
    const speech = await environmentReadAloud.start(text, settings, signal, from);
    signal.throwIfAborted();
    const audio = (speechAudio ??= new Audio());
    // CORS mode, like the environment's API requests, so the waveform can read what plays.
    audio.crossOrigin = "anonymous";
    audio.defaultPlaybackRate = audio.playbackRate = speech.rate(settings.speed);
    // Where in the speech the element's audio starts, once a seek opened it again.
    let opensAt = 0;
    let openingAt: number | null = null;
    let closeStream = openStreamedAudio(audio, speech.url);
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
    // Replacing src interrupts a pending play(). Keep the controller waiting for the new one.
    let latestPlay: Promise<void>;
    const play = () => {
      const request: Promise<void> = audio.play().catch((error: unknown) => {
        if (request !== latestPlay) return latestPlay;
        throw error;
      });
      latestPlay = request;
      return request;
    };
    return {
      play,
      pause: () => audio.pause(),
      stop: () => {
        if (timed) for (const type of CLOCK_EVENTS) audio.removeEventListener(type, timed.refresh);
        timed?.stop();
        closeStream();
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
        if (seekable(audio, seconds - opensAt)) {
          openingAt = null;
          audio.currentTime = seconds - opensAt;
        } else if (openingAt !== seconds || audio.readyState > 0) {
          // A live stream ignores seeks beyond what the browser can seek; the environment opens
          // the audio there instead.
          const playing = !audio.paused;
          opensAt = seconds;
          openingAt = seconds;
          closeStream();
          closeStream = openStreamedAudio(audio, speech.urlAt(seconds));
          if (playing) void play().catch(() => {});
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

// Chrome treats chunked audio/mpeg without Content-Length as non-seekable; streaming through
// MediaSource keeps buffered audio seekable in memory instead of reopening the HTTP stream.
function openStreamedAudio(audio: HTMLAudioElement, url: string) {
  if (typeof MediaSource === "undefined" || !MediaSource.isTypeSupported(STREAMED_AUDIO_MIME)) {
    audio.src = url;
    return () => {};
  }
  const controller = new AbortController();
  const { signal } = controller;
  const source = new MediaSource();
  const objectUrl = URL.createObjectURL(source);
  const wait = (target: EventTarget, event: string) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const finish = () => {
        target.removeEventListener(event, finish);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      target.addEventListener(event, finish, { once: true });
      signal.addEventListener("abort", finish, { once: true });
    });
  const opened = (
    source.readyState === "open" ? Promise.resolve() : wait(source, "sourceopen")
  ).then(() => URL.revokeObjectURL(objectUrl));
  const pending = fetch(url, { signal, mode: "cors", credentials: "same-origin" });
  audio.src = objectUrl;
  const fail = async () => {
    await opened;
    if (!signal.aborted && source.readyState === "open") {
      try {
        source.endOfStream("network");
      } catch {
        // SourceBuffer may still be updating or MediaSource already closed.
      }
    }
  };
  void (async () => {
    try {
      const response = await pending;
      if (!response.ok || !response.body) return await fail();
      await opened;
      if (signal.aborted || source.readyState !== "open") return;
      const buffer = source.addSourceBuffer(STREAMED_AUDIO_MIME);
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value.byteLength) continue;
          if (buffer.updating) await wait(buffer, "updateend");
          if (signal.aborted || source.readyState !== "open") return;
          buffer.appendBuffer(value);
          await wait(buffer, "updateend");
        }
        if (buffer.updating) await wait(buffer, "updateend");
        if (!signal.aborted && source.readyState === "open") source.endOfStream();
      } finally {
        void reader.cancel().catch(() => {});
      }
    } catch {
      if (!signal.aborted) await fail();
    }
  })();
  return () => {
    controller.abort();
    URL.revokeObjectURL(objectUrl);
  };
}
