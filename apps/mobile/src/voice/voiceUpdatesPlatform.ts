import {
  VoicePlaybackRefused,
  layerVoiceUpdates,
  noticeVoiceInteraction,
} from "@t3tools/client-runtime/voice-updates";
import type { ReadAloudState, SpeechPlayback } from "@t3tools/client-runtime/read-aloud";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import * as Device from "expo-device";
import { AppState, Platform } from "react-native";

import { appAtomRegistry } from "../state/atom-registry";
import { mobilePreferencesAtom } from "../state/preferences";

// The server waits five seconds for the answer; audio that starts later must not play at all.
const START_BUDGET_MS = 4_000;

const isPlaybackRefused = Schema.is(VoicePlaybackRefused);
const IDLE: ReadAloudState = { id: null, status: "idle" };

const readAloudSettings = () => {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? (preferences.value.readAloud ?? DEFAULT_READ_ALOUD_SETTINGS)
    : DEFAULT_READ_ALOUD_SETTINGS;
};

let current: {
  readonly abort: AbortController;
  playback: SpeechPlayback | null;
} | null = null;

function stopSpeaking() {
  const stopping = current;
  current = null;
  stopping?.abort.abort();
  stopping?.playback?.stop();
}

async function startSpeaking(message: string): Promise<void> {
  // A static import closes a cycle (connection/runtime -> here -> playback -> state/session ->
  // connection/runtime) that throws at launch, so load playback only when a line is spoken.
  const { readAloudController, readAloudPlayback } =
    await import("../features/read-aloud/playback").catch(() => {
      throw new VoicePlaybackRefused({ reason: "playback_failed" });
    });
  const saved = readAloudSettings();
  // With read aloud off a voice update still speaks, in the system voice, and only in the
  // foreground: a locked phone must not talk on its own.
  const settings = {
    ...(saved.provider === "off"
      ? { ...saved, provider: "system" as const, environmentId: null, voice: "", model: "" }
      : saved),
    backgroundPlayback: false,
  };
  stopSpeaking();
  // One voice at a time: the system voice queues a new line behind a paused reading.
  const reading = readAloudController.getSnapshot().status;
  if (reading !== "idle" && reading !== "error") readAloudController.stop();
  const speaking: NonNullable<typeof current> = { abort: new AbortController(), playback: null };
  current = speaking;
  const stopIfCurrent = () => {
    if (current === speaking) stopSpeaking();
  };
  const timer = setTimeout(() => speaking.abort.abort(), START_BUDGET_MS);
  try {
    // Interruptions stop the line instead of pausing read aloud.
    const playback = await readAloudPlayback({
      pause: stopIfCurrent,
      resume: async () => {},
      getSnapshot: () => IDLE,
    })(message, settings, speaking.abort.signal);
    if (current !== speaking || speaking.abort.signal.aborted) {
      playback.stop();
      throw new VoicePlaybackRefused({ reason: "playback_failed" });
    }
    speaking.playback = playback;
    // Stopping releases the audio session, the foreground listener and the player.
    void playback.finished.then(stopIfCurrent, stopIfCurrent);
    try {
      await playback.play();
    } catch {
      stopIfCurrent();
      throw new VoicePlaybackRefused({ reason: "playback_failed" });
    }
  } catch (error) {
    stopIfCurrent();
    if (isPlaybackRefused(error)) throw error;
    throw new VoicePlaybackRefused({ reason: "playback_failed" });
  } finally {
    clearTimeout(timer);
  }
}

const describeDevice = () => {
  const name = Device.modelName ?? (Platform.OS === "ios" ? "iPhone" : "Android phone");
  return `${name} (${Platform.OS === "ios" ? "iOS" : "Android"} app)`;
};

const layerForegroundInteraction = Layer.effectDiscard(
  Effect.acquireRelease(
    Effect.sync(() => {
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") noticeVoiceInteraction();
      });
      return () => subscription.remove();
    }),
    (remove) => Effect.sync(remove),
  ),
);

export const layerMobileVoiceUpdates = Layer.merge(
  layerForegroundInteraction,
  layerVoiceUpdates({
    clientKind: Platform.OS === "ios" ? "ios" : "android",
    deviceLabel: describeDevice,
    refusal: () =>
      !readAloudSettings().speakAgentUpdates
        ? "voice_off_on_device"
        : AppState.currentState !== "active"
          ? "app_in_background"
          : null,
    start: startSpeaking,
  }),
);
