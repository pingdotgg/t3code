import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentPresentation } from "../connection/presentation.ts";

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
 * Names the chosen environment once it is known to be out of reach: the mic stays and a press says so.
 * The first connection attempt does not count, or every launch would call it disconnected. Retries
 * during a server update also report "connecting", so that phase keeps the previous answer.
 */
export const createDisconnectedVoiceLabelAtom = (
  presentationAtom: (
    id: EnvironmentId,
  ) => Atom.Atom<Pick<EnvironmentPresentation, "connection" | "entry"> | null>,
) =>
  Atom.family((id: EnvironmentId | null) =>
    Atom.make((get): string | null => {
      const presentation = id === null ? null : get(presentationAtom(id));
      if (!presentation || presentation.connection.phase === "connected") return null;
      return presentation.connection.phase === "connecting"
        ? Option.getOrNull(get.self<string | null>())
        : presentation.entry.target.label;
    }).pipe(Atom.keepAlive),
  );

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
