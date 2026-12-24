import type { VoiceInputPhase, VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-i18n";

import { m, type MessageResolver } from "../../i18n/messages.ts";

export type VoiceComposerPresentation = {
  readonly leadingAction: "cancel" | null;
  readonly trailingAction: "mic" | "confirm";
  readonly showsSend: boolean;
  readonly statusKind: "active" | "error" | null;
  readonly statusLabel: string | null;
  readonly confirmationEnabled: boolean;
};

export function formatVoiceElapsed(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  return `${Math.floor(clamped / 60)}:${String(clamped % 60).padStart(2, "0")}`;
}

export function resolveVoiceComposerPresentation(
  state: VoiceInputState,
  resolve: MessageResolver = m,
): VoiceComposerPresentation {
  switch (state.phase) {
    case "idle":
      return {
        leadingAction: null,
        trailingAction: "mic",
        showsSend: true,
        statusKind: null,
        statusLabel: null,
        confirmationEnabled: false,
      };
    case "error":
      return {
        leadingAction: null,
        trailingAction: "mic",
        showsSend: true,
        statusKind: "error",
        statusLabel: state.error,
        confirmationEnabled: false,
      };
    case "preparing":
      return {
        leadingAction: "cancel",
        trailingAction: "confirm",
        showsSend: false,
        statusKind: "active",
        statusLabel: resolve(msg({ context: "voice input status" })`Preparing`),
        confirmationEnabled: false,
      };
    case "recording":
      return {
        leadingAction: "cancel",
        trailingAction: "confirm",
        showsSend: false,
        statusKind: "active",
        statusLabel: resolve(msg({ context: "voice input status" })`Recording`),
        confirmationEnabled: true,
      };
    case "post-processing":
    case "transcribing":
      return {
        leadingAction: "cancel",
        trailingAction: "confirm",
        showsSend: false,
        statusKind: "active",
        statusLabel:
          state.phase === "post-processing"
            ? resolve(msg({ context: "voice input status" })`Cleaning up`)
            : resolve(msg({ context: "voice input status" })`Transcribing`),
        confirmationEnabled: false,
      };
  }
}

/**
 * What a send tapped during dictation does on a phase change: it runs only once the transcript
 * reached the draft and the session is idle; a cancel or failure drops it.
 */
export function resolvePendingVoiceSend(
  phase: VoiceInputPhase,
  committed: boolean,
): "wait" | "fire" | "clear" {
  switch (phase) {
    case "idle":
      return committed ? "fire" : "clear";
    case "error":
      return "clear";
    case "preparing":
    case "recording":
    case "transcribing":
    case "post-processing":
      return "wait";
  }
}
