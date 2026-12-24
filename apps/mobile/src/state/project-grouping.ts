import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_PROJECT_GROUPING_SETTINGS,
  sameProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom } from "./preferences";
import { resolveMobileProjectGroupingSettings } from "./project-grouping.logic";

export * from "./project-grouping.logic";

/** Keeps its value while other preferences change, so lists grouped by it stay as they are. */
export const mobileProjectGroupingAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? resolveMobileProjectGroupingSettings(preferences.value)
    : DEFAULT_PROJECT_GROUPING_SETTINGS;
}).pipe(Atom.withEquality(sameProjectGroupingSettings), Atom.withLabel("mobile:project-grouping"));

export function useMobileProjectGroupingSettings() {
  return useAtomValue(mobileProjectGroupingAtom);
}

export function readMobileProjectGroupingSettings() {
  return appAtomRegistry.get(mobileProjectGroupingAtom);
}
