import type { VoiceInputPhase, VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

type VoiceComposerPresentation = {
  readonly statusLabel: string | null;
};

export function resolveVoiceComposerPresentation(
  state: VoiceInputState,
  elapsedSeconds: number,
  resolve: MessageResolver = m,
): VoiceComposerPresentation {
  switch (state.phase) {
    case "idle":
      return {
        statusLabel: null,
      };
    case "error":
      return {
        statusLabel: state.error,
      };
    case "preparing":
      return {
        statusLabel: resolve(msg({ context: "voice input status" })`Preparing`),
      };
    case "recording": {
      const seconds = Math.max(0, Math.floor(elapsedSeconds));
      return {
        statusLabel: resolve(
          msg`Recording ${{ time: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` }}`,
        ),
      };
    }
    case "transcribing":
    case "post-processing":
      return {
        statusLabel: resolve(msg({ context: "voice input status" })`Transcribing`),
      };
  }
}

/**
 * A send tapped during dictation waits for the transcript to reach the draft. Any other way out
 * of dictation (cancel, failure, no speech, a stale draft) drops it so the old draft never sends.
 */
export function resolvePendingDictationSend(input: {
  readonly phase: VoiceInputPhase;
  readonly committed: boolean;
  readonly sameOwner: boolean;
}): "wait" | "send" | "clear" {
  if (!input.sameOwner || input.phase === "error") return "clear";
  if (input.phase !== "idle") return "wait";
  return input.committed ? "send" : "clear";
}
