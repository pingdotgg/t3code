import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { Preferences } from "../persistence/mobile-preferences";
import { mobilePreferencesAtom } from "./preferences";

const preferenceAtom = <A>(label: string, read: (preferences: Preferences) => A) =>
  Atom.make((get) => {
    const result = get(mobilePreferencesAtom);
    return read(AsyncResult.isSuccess(result) ? result.value : {});
  }).pipe(Atom.keepAlive, Atom.withLabel(`mobile:diff-preference:${label}`));

export const diffIgnoreWhitespaceAtom = preferenceAtom(
  "ignore-whitespace",
  (preferences) => preferences.diffIgnoreWhitespace === true,
);

export const diffFilesCollapsedAtom = preferenceAtom(
  "files-collapsed",
  (preferences) => preferences.diffFilesCollapsed === true,
);

export const diffColorSchemeAtom = preferenceAtom(
  "color-scheme",
  (preferences) => preferences.diffColorScheme ?? "red-green",
);
