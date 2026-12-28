import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

/** What the add-environment form holds, as typed, so closing the form doesn't lose it. */
export interface PairingDraft {
  readonly host: string;
  readonly code: string;
  /** The known machine the form was opened for; its code must not be offered to another one. */
  readonly target: EnvironmentId | null;
}

/** In memory only, since the code is a credential. Cleared once pairing succeeds. */
export const pairingDraftAtom = Atom.make<PairingDraft | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("pairing-draft"),
);

/** A pairing request may clear only the draft it started with. */
export const pairingDraftIsCurrent = (
  current: PairingDraft | null,
  submitted: PairingDraft | null,
): boolean => current === submitted;
