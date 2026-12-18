import {
  VoicePlaybackRefused,
  layerVoiceUpdates,
  noticeVoiceInteraction,
} from "@t3tools/client-runtime/voice-updates";
import type { SpeechPlayback } from "@t3tools/client-runtime/read-aloud";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { isElectron } from "../env";
import { describeWebDevice } from "./deviceLabel";

// The server waits five seconds for the answer; audio that starts later must not play at all.
const START_BUDGET_MS = 4_000;
// A system voice reports a refusal only after it was asked to speak.
const REFUSAL_WINDOW_MS = 250;

// The settings module reaches the connection runtime that mounts this layer, so it loads after it.
let getClientSettings: (typeof import("../hooks/useSettings"))["getClientSettings"] | null = null;
const readAloudSettings = () => (getClientSettings ? getClientSettings().readAloud : null);

const isPlaybackRefused = Schema.is(VoicePlaybackRefused);

let current: { readonly playback: SpeechPlayback; readonly abort: AbortController } | null = null;

const isAutoplayRefusal = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "name" in error &&
  error.name === "NotAllowedError";

async function startSpeaking(message: string): Promise<void> {
  const saved = readAloudSettings();
  if (saved === null) throw new VoicePlaybackRefused({ reason: "playback_failed" });
  // With read aloud off a voice update still speaks, in the browser's own voice.
  const settings =
    saved.provider === "off"
      ? { ...saved, provider: "system" as const, environmentId: null, voice: "", model: "" }
      : saved;
  current?.abort.abort();
  current?.playback.stop();
  current = null;
  const abort = new AbortController();
  const timer = window.setTimeout(() => abort.abort(), START_BUDGET_MS);
  try {
    // Loaded on first use: the read-aloud module reaches the connection runtime that mounts this one.
    const { startReadAloudPlayback } = await import("../speech/readAloud");
    const playback = await startReadAloudPlayback(message, settings, abort.signal);
    if (abort.signal.aborted) {
      playback.stop();
      throw new VoicePlaybackRefused({ reason: "playback_failed" });
    }
    current = { playback, abort };
    try {
      await playback.play();
      await Promise.race([
        playback.finished,
        new Promise<void>((resolve) => window.setTimeout(resolve, REFUSAL_WINDOW_MS)),
      ]);
    } catch (error) {
      playback.stop();
      current = null;
      throw new VoicePlaybackRefused({
        reason: isAutoplayRefusal(error) ? "autoplay_blocked" : "playback_failed",
      });
    }
    void playback.finished.then(
      () => {
        if (current?.playback === playback) current = null;
      },
      () => {},
    );
  } catch (error) {
    if (isPlaybackRefused(error)) throw error;
    throw new VoicePlaybackRefused({ reason: "playback_failed" });
  } finally {
    window.clearTimeout(timer);
  }
}

const layerInteractionListeners = Layer.effectDiscard(
  Effect.acquireRelease(
    Effect.sync(() => {
      const options = { capture: true, passive: true } as const;
      const events = ["focus", "keydown", "pointerdown"] as const;
      for (const type of events) window.addEventListener(type, noticeVoiceInteraction, options);
      return () => {
        for (const type of events)
          window.removeEventListener(type, noticeVoiceInteraction, options);
      };
    }),
    (remove) => Effect.sync(remove),
  ),
);

const layerSettingsAccess = Layer.effectDiscard(
  Effect.promise(async () => {
    getClientSettings = (await import("../hooks/useSettings")).getClientSettings;
  }),
);

export const layerWebVoiceUpdates = Layer.mergeAll(
  layerInteractionListeners,
  layerSettingsAccess,
  layerVoiceUpdates({
    clientKind: isElectron ? "desktop" : "web",
    deviceLabel: () =>
      describeWebDevice({ userAgent: navigator.userAgent, isDesktopApp: isElectron }),
    refusal: () =>
      readAloudSettings()?.speakAgentUpdates === false
        ? "voice_off_on_device"
        : document.visibilityState === "hidden"
          ? "app_in_background"
          : null,
    start: startSpeaking,
  }),
);
