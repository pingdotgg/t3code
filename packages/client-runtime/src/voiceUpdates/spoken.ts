import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { SpokenOutcome } from "@t3tools/shared/toolOutput";
import { parseSpeakFailure, type SpeakFailure } from "@t3tools/shared/voiceUpdatesText";

function notSpokenLabel(failure: SpeakFailure | undefined, resolve: M): string {
  switch (failure?.kind) {
    case undefined:
      return resolve(msg("Not spoken"));
    case "voice_off":
      return resolve(msg("Not spoken: voice updates are off in this chat"));
    case "no_answer":
      return resolve(msg("Not spoken: no answer to the voice request"));
    case "child_thread":
      return resolve(msg("Not spoken: no one is listening in this thread"));
    case "no_device":
      return resolve(msg("Not spoken: no device was active recently"));
    case "device_disconnected":
      return resolve(msg`Not spoken: ${{ device: failure.device }} is no longer connected`);
    case "no_response":
      return resolve(msg`Not spoken: ${{ device: failure.device }} did not respond`);
    case "cannot_play":
      switch (failure.reason) {
        case "app_in_background":
          return resolve(msg`Not spoken: ${{ device: failure.device }} is in the background`);
        case "voice_off_on_device":
          return resolve(msg`Not spoken: voice updates are off on ${{ device: failure.device }}`);
        case "autoplay_blocked":
          return resolve(
            msg`Not spoken: ${{ device: failure.device }} blocked audio until you interact with the page`,
          );
        case "playback_failed":
          return resolve(msg`Not spoken: ${{ device: failure.device }} could not play the audio`);
      }
  }
}

/** One line under a spoken row: where it played, or why nothing did. */
export function spokenOutcomeLabel(outcome: SpokenOutcome, resolve: M = mFallback): string | null {
  switch (outcome.state) {
    case "waiting":
      return resolve(msg("Waiting…"));
    case "spoken":
      return resolve(msg`Spoken on ${{ device: outcome.device }}`);
    case "not_spoken":
      return notSpokenLabel(
        outcome.reason === undefined ? undefined : parseSpeakFailure(outcome.reason),
        resolve,
      );
    case "unknown":
      return null;
  }
}
