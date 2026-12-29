import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../state/atom-registry";

// iOS shows the account in a sheet of its own: the iPhone Duo's side rail never takes the bars
// of Clerk's navigation stack inside a native-stack screen.
export const accountSheetAtom = Atom.make<"closed" | "open" | "closing">("closed").pipe(
  Atom.keepAlive,
);

export const accountSheetPresentedAtom = Atom.make((get) => get(accountSheetAtom) !== "closed");

/** Opens sign-in, or the account profile when signed in. */
export function openAccount() {
  appAtomRegistry.set(accountSheetAtom, "open");
}

export function closeAccount() {
  appAtomRegistry.set(accountSheetAtom, "closing");
}
