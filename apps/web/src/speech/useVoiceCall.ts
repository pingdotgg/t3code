import {
  createVoiceCallController,
  type VoiceCallBargeInMonitor,
  type VoiceCallController,
  type VoiceCallMessage,
  type VoiceCallSnapshot,
  type VoiceCallSttCallbacks,
} from "@t3tools/client-runtime/voice-call";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import type { SpeechStreamText } from "@t3tools/contracts/speech";
import { useGT } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { useClientSettings } from "../hooks/useSettings";
import { useStableCallback } from "../hooks/useStableCallback";
import { threadLinkOrigins } from "../components/chat/MarkdownThreadLink";
import { readAloudController } from "./readAloud";
import type { useEnvironmentSpeechInput } from "./useEnvironmentSpeechInput";

const SILENT_WAV =
  "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";

/**
 * Resolves the Read Aloud settings to use for Voice Call and per-reply Speak when Voice Call is
 * enabled. Uses the user's configured Read Aloud provider when active, falling back to browser
 * `speechSynthesis` when Read Aloud is off so Voice Call works out of the box.
 */
export function resolveVoiceCallReadAloudSettings(
  readAloud: ReadAloudSettings,
): ReadAloudSettings | null {
  if (readAloud.provider !== "off") return readAloud;
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    return { ...readAloud, provider: "system" };
  }
  return null;
}

function formatSpeechPreview(preview: SpeechStreamText | null): string {
  if (!preview) return "";
  const committed = preview.committed.trim();
  const tentative = preview.tentative.trim();
  if (committed && tentative) return `${committed} ${tentative}`;
  return committed || tentative;
}

/**
 * Lightweight echo-cancelled microphone RMS monitor used during TTS playback so talking
 * interrupts playback (voice barge-in). Fails silently to tap barge-in if audio capture is
 * unavailable.
 */
function createMicBargeInMonitor(): VoiceCallBargeInMonitor {
  return {
    start: (onSpeechDetected) => {
      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices?.getUserMedia ||
        typeof AudioContext === "undefined"
      ) {
        return () => {};
      }
      let stopped = false;
      let stream: MediaStream | null = null;
      let audioContext: AudioContext | null = null;
      let intervalId: ReturnType<typeof setInterval> | null = null;

      const cleanup = () => {
        stopped = true;
        if (intervalId !== null) {
          clearInterval(intervalId);
          intervalId = null;
        }
        stream?.getTracks().forEach((track) => track.stop());
        stream = null;
        void audioContext?.close();
        audioContext = null;
      };

      void navigator.mediaDevices
        .getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        })
        .then((captured) => {
          if (stopped) {
            captured.getTracks().forEach((track) => track.stop());
            return;
          }
          stream = captured;
          const context = new AudioContext();
          audioContext = context;
          const source = context.createMediaStreamSource(captured);
          const analyser = context.createAnalyser();
          analyser.fftSize = 512;
          source.connect(analyser);
          const samples = new Float32Array(analyser.fftSize);
          let consecutiveHits = 0;

          intervalId = setInterval(() => {
            if (stopped) return;
            analyser.getFloatTimeDomainData(samples);
            let sumSquares = 0;
            for (const sample of samples) sumSquares += sample * sample;
            const rms = Math.sqrt(sumSquares / samples.length);
            if (rms >= 0.16) {
              consecutiveHits += 1;
              if (consecutiveHits >= 3) {
                cleanup();
                onSpeechDetected();
              }
            } else {
              consecutiveHits = 0;
            }
          }, 80);
        })
        .catch(() => {
          // Tap barge-in remains available if microphone monitoring cannot start.
        });

      return cleanup;
    },
  };
}

type SpeechInputHandle = ReturnType<typeof useEnvironmentSpeechInput>;

export type UseVoiceCallInput = {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly windowsDrivePaths: boolean | undefined;
  readonly routeThreadKey: string | null;
  readonly messages: ReadonlyArray<VoiceCallMessage>;
  readonly phase: string;
  readonly runtimeStatus: string | null;
  readonly latestRunStatus: string | null;
  readonly speechInput: SpeechInputHandle;
  readonly clearDraft: () => void;
  readonly sendText: (text: string) => boolean;
  readonly interrupt: () => void;
};

export type VoiceCallHandle = {
  readonly snapshot: VoiceCallSnapshot;
  readonly toggleCall: () => void;
  readonly hangUp: () => void;
  readonly toggleMute: () => void;
  readonly bargeIn: () => void;
  readonly sendNow: () => void;
  readonly dismissError: () => void;
};

export function useVoiceCall(input: UseVoiceCallInput): VoiceCallHandle {
  const gt = useGT();
  const readAloudSettings = useClientSettings((value) => value.readAloud);
  const latestRef = useRef({ input, readAloudSettings });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes latest composer/speech handles to async voice call callbacks
  useLayoutEffect(() => {
    latestRef.current = { input, readAloudSettings };
  });

  const sttCallbacksRef = useRef<VoiceCallSttCallbacks | null>(null);
  const sttListeningNotifiedRef = useRef(false);
  const ttsUnsubRef = useRef<(() => void) | null>(null);
  const activeSpeakIdRef = useRef<string | null>(null);

  const stopTtsSubscription = useStableCallback(() => {
    if (ttsUnsubRef.current) {
      ttsUnsubRef.current();
      ttsUnsubRef.current = null;
    }
    activeSpeakIdRef.current = null;
  });

  const checkSttAvailability = useStableCallback(async () => {
    const { speechInput } = latestRef.current.input;
    if (speechInput.rawAudio) {
      return {
        ok: false as const,
        error: gt`Voice call requires speech transcription. Switch Dictation from raw audio in Settings → Voice.`,
      };
    }
    if (speechInput.destinationDisconnected) {
      return {
        ok: false as const,
        error: gt`The dictation environment is disconnected. Check Settings → Voice.`,
      };
    }
    if (!speechInput.available) {
      return {
        ok: false as const,
        error: gt`Voice input is unavailable. Configure Dictation in Settings → Voice.`,
      };
    }
    return { ok: true as const };
  });

  const startSttListening = useStableCallback(async (callbacks: VoiceCallSttCallbacks) => {
    sttCallbacksRef.current = callbacks;
    sttListeningNotifiedRef.current = false;
    latestRef.current.input.clearDraft();
    await latestRef.current.input.speechInput.start();
  });

  const stopSttListening = useStableCallback(async () => {
    const callbacks = sttCallbacksRef.current;
    if (!callbacks) return;
    latestRef.current.input.speechInput.submitAfterDictation((text) => {
      if (sttCallbacksRef.current !== callbacks) return;
      sttCallbacksRef.current = null;
      sttListeningNotifiedRef.current = false;
      callbacks.onFinal(text);
    });
  });

  const cancelSttListening = useStableCallback(() => {
    sttCallbacksRef.current = null;
    sttListeningNotifiedRef.current = false;
    latestRef.current.input.speechInput.cancel();
  });

  const checkTtsAvailability = useStableCallback(async () => {
    const resolved = resolveVoiceCallReadAloudSettings(latestRef.current.readAloudSettings);
    if (!resolved) {
      return {
        ok: false as const,
        error: gt`Read aloud is unavailable. Configure a provider in Settings → Voice.`,
      };
    }
    return { ok: true as const };
  });

  const speakTts = useStableCallback(
    async (
      id: string,
      text: string,
      callbacks: { readonly onEnded: () => void; readonly onError: (error: string) => void },
    ) => {
      stopTtsSubscription();
      readAloudController.stop();
      const resolved = resolveVoiceCallReadAloudSettings(latestRef.current.readAloudSettings);
      if (!resolved) {
        callbacks.onError(gt`Read aloud is unavailable. Configure a provider in Settings → Voice.`);
        return;
      }

      activeSpeakIdRef.current = id;
      let sawActive = false;
      ttsUnsubRef.current = readAloudController.subscribe(() => {
        if (activeSpeakIdRef.current !== id) return;
        const snap = readAloudController.getSnapshot();
        if (
          snap.id === id &&
          (snap.status === "loading" || snap.status === "playing" || snap.status === "paused")
        ) {
          sawActive = true;
          return;
        }
        if (snap.id === id && snap.status === "error") {
          stopTtsSubscription();
          callbacks.onError(snap.error ?? gt`Could not read response aloud.`);
          return;
        }
        if (sawActive && (snap.id !== id || snap.status === "idle")) {
          stopTtsSubscription();
          callbacks.onEnded();
        }
      });

      const { environmentId, windowsDrivePaths } = latestRef.current.input;
      await readAloudController.start(id, text, resolved, undefined, false, undefined, {
        windowsDrivePaths,
        appOrigins: threadLinkOrigins(environmentId),
      });
      // If the reply had no speakable text after markdown stripping, start() returns idle.
      const after = readAloudController.getSnapshot();
      if (activeSpeakIdRef.current === id && after.id !== id && after.status === "idle") {
        stopTtsSubscription();
        callbacks.onEnded();
      }
    },
  );

  const stopTts = useStableCallback(() => {
    stopTtsSubscription();
    readAloudController.stop();
  });

  const sendThreadText = useStableCallback((text: string) =>
    latestRef.current.input.sendText(text),
  );
  const interruptThread = useStableCallback(() => latestRef.current.input.interrupt());

  const [controller] = useState<VoiceCallController>(() =>
    createVoiceCallController({
      stt: {
        checkAvailability: checkSttAvailability,
        startListening: startSttListening,
        stopListening: stopSttListening,
        cancelListening: cancelSttListening,
      },
      tts: {
        checkAvailability: checkTtsAvailability,
        primeAudio: () => {
          try {
            const audio = new Audio(SILENT_WAV);
            void audio.play().catch(() => {});
          } catch {
            // Audio priming is best-effort for autoplay policies.
          }
        },
        speak: speakTts,
        stop: stopTts,
      },
      bargeInMonitor: createMicBargeInMonitor(),
      thread: {
        sendText: sendThreadText,
        interrupt: interruptThread,
      },
    }),
  );

  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards thread messages and lifecycle changes to the voice call state machine
  useEffect(() => {
    controller.syncThread({
      threadKey: input.routeThreadKey,
      messages: input.messages,
      phase: input.phase,
      runtimeStatus: input.runtimeStatus,
      latestRunStatus: input.latestRunStatus,
    });
  }, [
    controller,
    input.routeThreadKey,
    input.messages,
    input.phase,
    input.runtimeStatus,
    input.latestRunStatus,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bridges dictation phase, level, and streaming preview into the active voice call turn
  useEffect(() => {
    const callbacks = sttCallbacksRef.current;
    if (!callbacks) return;
    const { phase, error } = input.speechInput.state;
    if (phase === "recording") {
      if (!sttListeningNotifiedRef.current) {
        sttListeningNotifiedRef.current = true;
        callbacks.onListening();
      }
      callbacks.onLevel(input.speechInput.level);
      const previewText = formatSpeechPreview(input.speechInput.preview);
      if (previewText) callbacks.onPartial(previewText);
      return;
    }
    if (phase === "error") {
      sttCallbacksRef.current = null;
      sttListeningNotifiedRef.current = false;
      callbacks.onError(error ?? gt`Voice input failed.`);
    }
  }, [gt, input.speechInput.state, input.speechInput.level, input.speechInput.preview]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends any active call immediately if the user disables Voice Call in settings
  useEffect(() => {
    if (!input.enabled && (snapshot.active || snapshot.error !== null)) {
      controller.hangUp();
    }
  }, [controller, input.enabled, snapshot.active, snapshot.error]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases microphone, timers, and TTS playback on unmount
  useEffect(() => {
    return () => {
      stopTtsSubscription();
      controller.dispose();
    };
  }, [controller, stopTtsSubscription]);

  return {
    snapshot,
    toggleCall: controller.toggleCall,
    hangUp: controller.hangUp,
    toggleMute: controller.toggleMute,
    bargeIn: controller.bargeIn,
    sendNow: controller.sendNow,
    dismissError: controller.dismissError,
  };
}
