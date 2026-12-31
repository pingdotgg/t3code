import { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";

/** Where this device's microphone audio may go: the consent grant every web client stores. */
export const VOICE_AUDIO_GRANT_STORAGE_KEY = "t3code:voice-audio-grant:v1";

/** A pending cloud choice counts once this key, for its grant id, holds `true`. */
export const voiceAudioGrantSavedKey = (id: string) =>
  `${VOICE_AUDIO_GRANT_STORAGE_KEY}:saved:${id}`;

// "device" is Apple Speech in the macOS desktop app. Audio stays on this device, so it stays out of the shared contract.
export const AudioDestination = Schema.Union([
  VoiceTranscriptionDestination,
  Schema.Struct({ kind: Schema.Literal("device") }),
]);
export type AudioDestination = typeof AudioDestination.Type;

export const AudioGrant = Schema.Struct({ id: Schema.String, destination: AudioDestination });
export type AudioGrant = typeof AudioGrant.Type;

/** Null until a destination is chosen; "off" once voice input was switched off. */
export const SavedAudioChoice = Schema.Union([Schema.NullOr(AudioGrant), Schema.Literal("off")]);
export type SavedAudioChoice = typeof SavedAudioChoice.Type;

/** A cloud choice waits as `pending` until its key is saved; `previous` applies meanwhile. */
export const AudioChoice = Schema.Union([
  SavedAudioChoice,
  Schema.Struct({ pending: AudioGrant, previous: SavedAudioChoice }),
]);
export type AudioChoice = typeof AudioChoice.Type;

/**
 * True once the chosen environment is known to be out of reach: the mic stays and a press says so.
 * The first connection attempt does not count, or every launch would call it disconnected.
 */
export const voiceDestinationDisconnected = (phase: EnvironmentConnectionPhase | undefined) =>
  phase !== undefined && phase !== "connected" && phase !== "connecting";

export const pendingAudioGrant = (choice: AudioChoice): AudioGrant | null =>
  choice && choice !== "off" && "pending" in choice ? choice.pending : null;

/**
 * The choice in effect, given the pending grant's saved marker: `null` when it is confirmed
 * missing, `undefined` when it could not be read.
 */
export function activeAudioChoice(
  choice: AudioChoice,
  marker: string | null | undefined,
): SavedAudioChoice {
  if (!choice || choice === "off" || !("pending" in choice)) return choice;
  // Only a confirmed missing marker means the previous grant still applies.
  if (marker === null) return choice.previous;
  return marker === "true" ? choice.pending : "off";
}
