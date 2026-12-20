import { msg } from "gt-i18n";

import type { VoiceModePauseReason } from "./controller.ts";

/** What a paused session tells the person, the same on every client. */
export const VOICE_MODE_PAUSE_REASONS: Readonly<Record<VoiceModePauseReason, string>> = {
  muted: msg("Muted"),
  "reading-stopped": msg("Stopped reading"),
  "draft-in-use": msg("Paused. Send or clear your draft to keep talking."),
  "thread-busy": msg("Paused while the thread is busy. Resume when it finishes."),
  "approval-pending": msg("Paused. Review the approval in the thread."),
  "question-pending": msg("Paused. Answer the question in the thread."),
  disconnected: msg("Paused while disconnected from this environment."),
  backgrounded: msg("Paused when the app went to the background."),
  "screen-left": msg("Paused when you left the thread."),
  unsupported: msg("Paused. Voice Mode needs transcripts; turn off Raw audio in Voice settings."),
  "read-aloud-busy": msg("Paused while another reply is read aloud."),
  "microphone-blocked": msg("Paused. Microphone access is blocked."),
  "microphone-failed": msg("Paused. The microphone didn’t start; check Voice settings."),
  "microphone-disconnected": msg("Paused. The microphone stopped."),
  "transcription-failed": msg("Paused. Transcription failed."),
  "no-speech": msg("Paused. No speech heard."),
  "send-blocked": msg("Paused. The message wasn’t sent."),
  "send-uncertain": msg(
    "Paused. The message may not have been sent; check the thread before sending it again.",
  ),
  "no-reply": msg("Paused. The turn ended without a reply."),
  "playback-failed": msg("Paused. The reply couldn’t be read aloud."),
};
