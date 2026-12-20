import type { VoiceModeState } from "@t3tools/client-runtime/voice-mode";

export type VoiceModePanelAction = "send-now" | "mute" | "stop-reading" | "unmute" | "resume";

/** The one action that fits each moment; exiting is always offered beside it. */
export function voiceModePanelActions(state: VoiceModeState): ReadonlyArray<VoiceModePanelAction> {
  switch (state.phase) {
    case "starting":
    case "finalizing":
      return ["mute"];
    case "listening":
      return ["send-now", "mute"];
    case "speaking":
      return ["stop-reading"];
    case "paused":
      return [state.reason === "muted" ? "unmute" : "resume"];
    default:
      return [];
  }
}

/** A transcript the paused session kept for the person to review, and what became of it. */
export function voiceModeUnsentTranscript(
  state: VoiceModeState,
): { readonly delivery: "unknown" | "sent" | "not-sent"; readonly text: string } | null {
  if (state.phase !== "paused" || !state.transcript) return null;
  const delivery =
    state.reason === "send-uncertain"
      ? "unknown"
      : state.reason === "no-reply"
        ? "sent"
        : "not-sent";
  return { delivery, text: state.transcript };
}

export function voiceModeButtonPress(
  active: boolean,
  unavailableReason: string | null,
): "exit" | "explain" | "start" {
  if (active) return "exit";
  return unavailableReason === null ? "start" : "explain";
}
