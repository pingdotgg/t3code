import {
  appleSystemSpeechRate,
  createEnvironmentReadAloud,
  createReadAloudController,
  type SpeechPlayback,
  type SpokenWord,
} from "@t3tools/client-runtime/read-aloud";
import { speakSpeechMath } from "@t3tools/client-runtime/voice-input";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { spokenWordAt, type SpeakMath } from "@t3tools/shared/read-aloud";
import { getLocale, getMessages } from "gt-react-native";
import { AsyncResult } from "effect/reactivity";
import { createAudioPlayer } from "expo-audio";
import { File, Paths } from "expo-file-system";
import * as Speech from "expo-speech";
import * as Option from "effect/Option";
import { AppState, Platform } from "react-native";
import type { EnvironmentId, ReadAloudSettings } from "@t3tools/contracts";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentSession } from "../../state/session";
import { createAudioPlaybackSession, disposeAudioPlayer } from "../../lib/audioSession";
import { uuidv4 } from "../../lib/uuid";
import { runSpeech } from "../voice-input/voiceDestination";

function pauseInBackground(settings: ReadAloudSettings) {
  const shouldPause = !settings.backgroundPlayback && AppState.currentState !== "active";
  if (shouldPause) readAloudController.pause();
  return shouldPause;
}

function watchForeground(settings: ReadAloudSettings) {
  const subscription = AppState.addEventListener("change", (state) => {
    if (!settings.backgroundPlayback && state !== "active") readAloudController.pause();
  });
  return () => subscription.remove();
}

function systemPlayback(text: string, settings: ReadAloudSettings): SpeechPlayback {
  let done: () => void = () => {};
  let fail: (error: Error) => void = () => {};
  const finished = new Promise<void>((resolve, reject) => {
    done = resolve;
    fail = reject;
  });
  let started = false;
  let offset = 0;
  let generation = 0;
  const listeners = new Set<(word: SpokenWord | null) => void>();
  const player = {
    play() {
      if (pauseInBackground(settings)) return;
      if (started && Platform.OS === "ios") {
        void Speech.resume().catch(fail);
        return;
      }
      started = true;
      const current = ++generation;
      const start = offset;
      Speech.speak(text.slice(start), {
        ...(settings.voice ? { voice: settings.voice } : {}),
        ...(settings.language !== "auto" ? { language: settings.language } : {}),
        rate: Platform.OS === "ios" ? appleSystemSpeechRate(settings.speed) : settings.speed,
        useApplicationAudioSession: true,
        onBoundary: (event: { charIndex: number }) => {
          if (current !== generation) return;
          offset = start + event.charIndex;
          const word = spokenWordAt(text, offset);
          for (const listener of listeners) listener(word);
        },
        onDone: () => {
          if (current === generation) done();
        },
        onError: (error) => {
          if (current === generation) fail(error);
        },
      });
    },
    pause() {
      if (Platform.OS === "ios") void Speech.pause().catch(fail);
      else {
        generation++;
        void Speech.stop().catch(fail);
      }
    },
  };
  const stopWatching = watchForeground(settings);
  const session = createAudioPlaybackSession(
    player,
    false,
    (requested) => {
      if (!requested) readAloudController.pause();
    },
    settings.backgroundPlayback,
  );
  return {
    play: async () => {
      if (pauseInBackground(settings)) return;
      if (!(await session.play())) throw new Error("Finish recording before reading aloud.");
    },
    pause: () => session.pause(),
    stop: () => {
      stopWatching();
      session.pause();
      generation++;
      void Speech.stop().catch(() => {});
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

/** Longer than any speech. */
const PLAYLIST_BUFFER_SECONDS = 24 * 60 * 60;

/** The whole speech as a file, once the environment has finished making it. */
async function downloadSpeech(url: string, signal: AbortSignal) {
  const file = new File(Paths.cache, `read-aloud-${uuidv4()}.mp3`);
  try {
    return await File.downloadFileAsync(url, file, { signal, idempotent: true });
  } catch (error) {
    deleteSpeech(file);
    throw error;
  }
}

function deleteSpeech(file: File) {
  try {
    if (file.exists) file.delete();
  } catch {}
}

const connection = (environmentId: EnvironmentId) =>
  Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
const environmentReadAloud = createEnvironmentReadAloud({ connection, run: runSpeech });

export const warmReadAloud = environmentReadAloud.warm;

/**
 * Words for the reply's formulas when replies render math, as screen readers say them. React Native
 * cannot run Speech Rule Engine, so the read-aloud environment reads them; without math rendering,
 * or without an environment, the reply's TeX is what is read.
 */
function prepareReadAloudMath(markdown: string): Promise<SpeakMath> | undefined {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences) || !preferences.value.mathRenderingEnabled)
    return undefined;
  const environmentId = preferences.value.readAloud?.environmentId;
  const prepared = environmentId ? connection(environmentId) : null;
  const formulas = markdownMathRanges(markdown);
  if (!prepared || formulas.length === 0) return undefined;
  return runSpeech(speakSpeechMath(prepared, formulas, getLocale())).then(
    ({ words }) => {
      const spoken = new Map(formulas.map((formula, index) => [formula.tex, words[index]]));
      return (tex: string) => spoken.get(tex) ?? undefined;
    },
    // An environment without formula speech reads the TeX, as the reply would without rendering.
    () => () => undefined,
  );
}

export const readAloudController = createReadAloudController(
  async (text, settings, signal, from) => {
    if (settings.provider === "system") {
      const voices =
        settings.voice || Platform.OS === "android" ? await Speech.getAvailableVoicesAsync() : [];
      signal.throwIfAborted();
      return systemPlayback(text, {
        ...settings,
        voice: voices.some((voice) => voice.identifier === settings.voice) ? settings.voice : "",
      });
    }
    const speech = await environmentReadAloud.start(text, settings, signal, from);
    const rate = speech.rate(settings.speed);
    // AVPlayer plays a stream of unknown length only at 1×, so iOS plays the playlist faster or
    // slower, or waits for the whole speech where an older environment has none.
    const changesRate = Platform.OS === "ios" && rate !== 1;
    const playlist = changesRate ? speech.playlistUrl : undefined;
    const file = changesRate && !playlist ? await downloadSpeech(speech.url, signal) : null;
    if (file && signal.aborted) deleteSpeech(file);
    signal.throwIfAborted();
    const player = createAudioPlayer(playlist ?? file?.uri ?? speech.url, {
      updateInterval: 500,
      // The environment drops speech nobody reads, so a paused player keeps loading all of it.
      ...(playlist ? { preferredForwardBufferDuration: PLAYLIST_BUFFER_SECONDS } : {}),
    });
    if (rate !== 1) player.setPlaybackRate(rate);
    // Where in the speech the player's audio starts: Android opens it again to seek.
    let opensAt = 0;
    const stopWatching = watchForeground(settings);
    const session = createAudioPlaybackSession(
      {
        play() {
          if (!pauseInBackground(settings)) player.play();
        },
        pause: (deactivateSession) => player.pause(deactivateSession),
      },
      false,
      (requested, reason) => {
        if (!requested) {
          if (reason !== "pause") player.setActiveForLockScreen(false);
          readAloudController.pause();
        }
      },
      settings.backgroundPlayback,
      // Native lock-screen Play bypasses JS, so a paused player must keep revocable ownership.
      settings.backgroundPlayback,
    );
    let stopped = false;
    let timed: ReturnType<typeof speech.timedWords> | null = null;
    // The environment measures the loudness: iOS cannot tap a stream of unknown length, and
    // Android samples only with the microphone permission.
    const timedWords = () =>
      (timed ??= speech.timedWords(
        () => ({
          seconds: opensAt + player.currentTime,
          rate: player.playbackRate,
          playing: player.playing,
        }),
        true,
      ));
    let done: () => void = () => {};
    let endWatch: ReturnType<typeof setInterval> | undefined;
    const finished = new Promise<void>((resolve, reject) => {
      done = resolve;
      if (playlist)
        void timedWords().ended.then((total) => {
          if (stopped) return;
          if (total === undefined) return reject(new Error("Could not play the generated speech."));
          // The playlist goes on after the speech, in silence.
          endWatch = setInterval(() => {
            if (player.currentTime >= total) resolve();
          }, 250);
        });
      player.addListener("playbackStatusUpdate", (status) => {
        timed?.refresh();
        if (status.didJustFinish) resolve();
        else if (status.error) reject(new Error("Could not play the generated speech."));
        else if (
          status.playing &&
          session.requested &&
          readAloudController.getSnapshot().status === "paused"
        )
          void readAloudController.resume();
        else if (
          session.requested &&
          status.isLoaded &&
          // ExoPlayer can be ready with no known duration for streamed speech.
          (Platform.OS === "android"
            ? status.playbackState === "ready"
            : status.duration > 0 && status.currentTime < status.duration) &&
          !status.playing &&
          !status.isBuffering &&
          status.timeControlStatus === "paused" &&
          readAloudController.getSnapshot().status === "playing"
        )
          readAloudController.pause();
      });
    });
    return {
      play: async () => {
        if (pauseInBackground(settings)) return;
        if (settings.backgroundPlayback)
          player.setActiveForLockScreen(
            true,
            { title: "T3 Code", artist: "Read aloud" },
            // The playlist's length is not the speech's.
            ...(playlist ? [{ isLiveStream: true }] : []),
          );
        if (!(await session.play())) throw new Error("Finish recording before reading aloud.");
      },
      pause: () => session.pause(),
      stop: () => {
        stopped = true;
        clearInterval(endWatch);
        timed?.stop();
        stopWatching();
        session.stop();
        // A released player goes on loading for a while, which keeps the environment speaking.
        if (playlist) player.replace(null);
        disposeAudioPlayer(player);
        if (file) deleteSpeech(file);
        done();
      },
      finished,
      words: (listener) => timedWords().subscribe(listener),
      seek: (at) => {
        const seconds = timed?.secondsAt(at);
        if (seconds === undefined) return false;
        if (Platform.OS === "android") {
          // ExoPlayer cannot seek a stream of unknown length; the environment opens it there.
          opensAt = seconds;
          player.replace(speech.urlAt(seconds));
          timed?.refresh();
        } else
          // Without a tolerance, a playlist seeks to the start of a segment.
          void player.seekTo(seconds, ...(playlist ? ([0, 0] as const) : [])).then(
            () => timed?.refresh(),
            () => {},
          );
        return true;
      },
      // A new rate is ignored on an iOS stream, so the controller reads on from the current word.
      ...(Platform.OS === "ios" && !file && !playlist
        ? {}
        : {
            setSpeed: (speed: number) => {
              player.setPlaybackRate(speech.rate(speed));
              timed?.refresh();
            },
          }),
      levels: (listener) => timedWords().followLevels(listener),
    };
  },
  getMessages,
  prepareReadAloudMath,
);
