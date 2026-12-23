import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

/** What the add-environment form holds, as typed, so closing the form doesn't lose it. */
export interface PairingDraft {
  readonly host: string;
  readonly code: string;
  /** The linked machine the form was opened for; its code must not be offered to another one. */
  readonly linked: EnvironmentId | null;
}

/** In memory only, since the code is a credential. Cleared once pairing succeeds. */
export const pairingDraftAtom = Atom.make<PairingDraft | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("pairing-draft"),
);
