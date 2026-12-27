// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT license.
import type { VoiceInputState } from "./controller.ts";

export const CONFIRM_VOICE_CANCEL_AFTER_MS = 10_000;

export function voiceCancelNeedsConfirmation(
  input: {
    readonly state: VoiceInputState;
    readonly recordingStartedAt: number | null | undefined;
  },
  now: number,
): boolean {
  return (
    input.state.phase === "recording" &&
    input.recordingStartedAt != null &&
    now - input.recordingStartedAt >= CONFIRM_VOICE_CANCEL_AFTER_MS
  );
}
