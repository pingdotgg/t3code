import type { VoiceInputPhase, VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export type VoiceComposerPresentation = {
  readonly leadingAction: "cancel" | null;
  readonly trailingAction: "mic" | "confirm";
  readonly showsSend: boolean;
  readonly statusKind: "active" | "error" | null;
  readonly statusLabel: string | null;
  readonly confirmationEnabled: boolean;
};

export function resolveVoiceComposerPresentation(
  state: VoiceInputState,
  elapsedSeconds: number,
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
    case "recording": {
      const seconds = Math.max(0, Math.floor(elapsedSeconds));
      return {
        leadingAction: "cancel",
        trailingAction: "confirm",
        showsSend: false,
        statusKind: "active",
        statusLabel: resolve(
          msg`Recording ${{ time: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` }}`,
        ),
        confirmationEnabled: true,
      };
    }
    case "transcribing":
    case "post-processing":
      return {
        leadingAction: "cancel",
        trailingAction: "confirm",
        showsSend: false,
        statusKind: "active",
        statusLabel: resolve(msg({ context: "voice input status" })`Transcribing`),
        confirmationEnabled: false,
      };
  }
}

export type DictationSendControls = {
  readonly stop: "enabled" | "busy" | "disabled";
  readonly send: "enabled" | "busy" | "disabled";
};

/** Stop keeps the transcript for review; send finishes and sends it. Null outside dictation. */
export function resolveDictationSendControls(
  phase: VoiceInputPhase,
  sendPending: boolean,
): DictationSendControls | null {
  switch (phase) {
    case "idle":
    case "error":
      return null;
    case "preparing":
      return { stop: "busy", send: "disabled" };
    case "recording":
      return { stop: "enabled", send: sendPending ? "busy" : "enabled" };
    case "transcribing":
    case "post-processing":
      return sendPending ? { stop: "disabled", send: "busy" } : { stop: "busy", send: "disabled" };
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
