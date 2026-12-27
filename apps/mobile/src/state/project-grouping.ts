import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom } from "./preferences";
import {
  DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS,
  resolveMobileProjectGroupingSettings,
} from "./project-grouping.logic";

export * from "./project-grouping.logic";

const settingsOf = (preferences: Atom.Type<typeof mobilePreferencesAtom>) =>
  AsyncResult.isSuccess(preferences)
    ? resolveMobileProjectGroupingSettings(preferences.value)
    : DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS;

export function useMobileProjectGroupingSettings() {
  return settingsOf(useAtomValue(mobilePreferencesAtom));
}

export function readMobileNewThreadSettings() {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return {
    settings: settingsOf(preferences),
    projectDefaultEnvironmentIds: AsyncResult.isSuccess(preferences)
      ? preferences.value.projectDefaultEnvironmentIds
      : undefined,
  };
}
