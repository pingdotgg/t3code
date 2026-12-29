import * as Atom from "effect/reactivity/Atom";

import { rootNavigationRef } from "../../lib/rootNavigation";

/** Opens sign-in, or the account profile when signed in. Android shows it as a route. */
export function openAccount() {
  rootNavigationRef.navigate("SettingsAuth");
}

export const accountSheetPresentedAtom = Atom.make(false);
