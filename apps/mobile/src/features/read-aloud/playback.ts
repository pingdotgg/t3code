import {
  appleSystemSpeechRate,
  createEnvironmentReadAloud,
  createReadAloudController,
  createSystemSpeech,
  type SpeechPlayback,
} from "@t3tools/client-runtime/read-aloud";
import { speakSpeechMath } from "@t3tools/client-runtime/voice-input";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import type { SpeakMath } from "@t3tools/shared/read-aloud";
import { getLocale, getMessages } from "gt-react-native";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { createAudioPlayer } from "expo-audio";
import { File, Paths } from "expo-file-system";
import * as Speech from "expo-speech";
import * as Option from "effect/Option";
import { AppState, Platform } from "react-native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentSession } from "../../state/session";
import { createAudioPlaybackSession, disposeAudioPlayer } from "../../lib/audioSession";
import { uuidv4 } from "../../lib/uuid";
import { runSpeech } from "../voice-input/voiceDestination";
import silence from "../../../assets/silence.aac";

const LOCK_SCREEN_METADATA = { title: "T3 Code", artist: "Read aloud" };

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
  const speech = createSystemSpeech({
    text,
    voice: JSON.stringify([settings.voice, settings.language]),
    speakPiece: (piece, { onWord, onDone, onError }) =>
      Speech.speak(piece, {
        ...(settings.voice ? { voice: settings.voice } : {}),
        ...(settings.language !== "auto" ? { language: settings.language } : {}),
        rate: Platform.OS === "ios" ? appleSystemSpeechRate(settings.speed) : settings.speed,
        useApplicationAudioSession: true,
        onBoundary: (event: { charIndex: number }) => onWord(event.charIndex),
        onDone,
        onError,
      }),
  });
  // System voices play outside expo-audio, which shows media controls only for its own players: a
  // silent loop beside the speech holds them.
  const controls = settings.backgroundPlayback
    ? createAudioPlayer(silence, { updateInterval: 500 })
    : null;
  if (controls) controls.loop = true;
  let started = false;
  const player = {
    play() {
      if (pauseInBackground(settings)) return;
      controls?.play();
      if (started && Platform.OS === "ios") {
        void Speech.resume().catch(speech.fail);
        return;
      }
      started = true;
      speech.speak();
    },
    pause(deactivateSession?: boolean) {
      controls?.pause(deactivateSession);
      if (Platform.OS === "ios") void Speech.pause().catch(speech.fail);
      else {
        speech.interrupt();
        void Speech.stop().catch(speech.fail);
      }
    },
  };
  const stopWatching = watchForeground(settings);
  const session = createAudioPlaybackSession(
    player,
    false,
    (requested, reason) => {
      if (!requested) {
        if (reason !== "pause") controls?.setActiveForLockScreen(false);
        readAloudController.pause();
      }
    },
    settings.backgroundPlayback,
    // Native lock-screen Play bypasses JS, so a paused player must keep revocable ownership.
    settings.backgroundPlayback,
  );
  let controlsPlaying = false;
  controls?.addListener("playbackStatusUpdate", ({ timeControlStatus }) => {
    // Only a change is a press or an interruption: a repeated report can predate a pause made here.
    if (timeControlStatus === "playing" && !controlsPlaying) {
      controlsPlaying = true;
      if (session.requested && readAloudController.getSnapshot().status === "paused")
        void readAloudController.resume();
    } else if (timeControlStatus === "paused" && controlsPlaying) {
      controlsPlaying = false;
      if (session.requested && readAloudController.getSnapshot().status === "playing")
        readAloudController.pause();
    }
  });
  return {
    play: async () => {
      if (pauseInBackground(settings)) return;
      // The loop's own length and position say nothing about the speech.
      controls?.setActiveForLockScreen(true, LOCK_SCREEN_METADATA, { isLiveStream: true });
      if (!(await session.play())) throw new Error("Finish recording before reading aloud.");
    },
    pause: () => session.pause(),
    stop: () => {
      stopWatching();
      session.stop();
      if (controls) disposeAudioPlayer(controls);
      speech.interrupt();
      void Speech.stop().catch(() => {});
      speech.finish();
    },
    finished: speech.finished,
    position: speech.position,
    words: speech.words,
  };
}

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
    // AVPlayer needs a finite file to play at a rate other than 1×.
    const file =
      Platform.OS === "ios" && rate !== 1 ? await downloadSpeech(speech.url, signal) : null;
    if (file && signal.aborted) deleteSpeech(file);
    signal.throwIfAborted();
    const player = createAudioPlayer(file?.uri ?? speech.url, { updateInterval: 500 });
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
    const finished = new Promise<void>((resolve, reject) => {
      done = resolve;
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
        if (settings.backgroundPlayback) player.setActiveForLockScreen(true, LOCK_SCREEN_METADATA);
        if (!(await session.play())) throw new Error("Finish recording before reading aloud.");
      },
      pause: () => session.pause(),
      stop: () => {
        timed?.stop();
        stopWatching();
        session.stop();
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
          void player.seekTo(seconds).then(
            () => timed?.refresh(),
            () => {},
          );
        return true;
      },
      // A new rate is ignored on an iOS stream, so the controller reads on from the current word.
      ...(Platform.OS === "ios" && !file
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
  {
    bufferedChunkSize: async (settings, signal) =>
      Platform.OS === "ios" && (await environmentReadAloud.usesPlayerSpeed(settings, signal))
        ? 200
        : undefined,
  },
);
