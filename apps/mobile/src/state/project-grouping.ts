import { useAtomValue } from "@effect/atom-react";
import * as Equal from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom } from "./preferences";
import {
  DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS,
  resolveMobileProjectGroupingSettings,
} from "./project-grouping.logic";

export * from "./project-grouping.logic";

// Equality keeps one object across unrelated preference saves, so lists do not regroup.
export const mobileProjectGroupingSettingsAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? resolveMobileProjectGroupingSettings(preferences.value)
    : DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS;
}).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("mobile-project-grouping-settings"));

export function useMobileProjectGroupingSettings() {
  return useAtomValue(mobileProjectGroupingSettingsAtom);
}

export function readMobileProjectGroupingSettings() {
  return appAtomRegistry.get(mobileProjectGroupingSettingsAtom);
}
