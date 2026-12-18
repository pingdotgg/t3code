import {
  VoicePlaybackRefused,
  layerVoiceUpdates,
  noticeVoiceInteraction,
} from "@t3tools/client-runtime/voice-updates";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import * as Device from "expo-device";
import { AppState, Platform } from "react-native";

import { startReadAloudPlayback } from "../features/read-aloud/playback";
import { appAtomRegistry } from "../state/atom-registry";
import { mobilePreferencesAtom } from "../state/preferences";

// The server waits five seconds for the answer; audio that starts later must not play at all.
const START_BUDGET_MS = 4_000;

const isPlaybackRefused = Schema.is(VoicePlaybackRefused);

const readAloudSettings = () => {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? (preferences.value.readAloud ?? DEFAULT_READ_ALOUD_SETTINGS)
    : DEFAULT_READ_ALOUD_SETTINGS;
};

let current: { readonly stop: () => void; readonly abort: AbortController } | null = null;

async function startSpeaking(message: string): Promise<void> {
  const saved = readAloudSettings();
  // With read aloud off a voice update still speaks, in the system voice, and only in the
  // foreground: a locked phone must not talk on its own.
  const settings = {
    ...(saved.provider === "off"
      ? { ...saved, provider: "system" as const, environmentId: null, voice: "", model: "" }
      : saved),
    backgroundPlayback: false,
  };
  current?.abort.abort();
  current?.stop();
  current = null;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), START_BUDGET_MS);
  try {
    const playback = await startReadAloudPlayback(message, settings, abort.signal);
    if (abort.signal.aborted) {
      playback.stop();
      throw new VoicePlaybackRefused({ reason: "playback_failed" });
    }
    current = { stop: playback.stop, abort };
    try {
      await playback.play();
    } catch {
      playback.stop();
      current = null;
      throw new VoicePlaybackRefused({ reason: "playback_failed" });
    }
    void playback.finished.then(
      () => {
        if (current?.stop === playback.stop) current = null;
      },
      () => {},
    );
  } catch (error) {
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
