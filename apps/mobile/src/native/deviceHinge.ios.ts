import * as AsyncResult from "effect/reactivity/AsyncResult";
import { modelId } from "expo-device";
import { Dimensions, Platform } from "react-native";

import { launchIsSettled, whenLaunchQuietOnScreen, whenLaunchSettled } from "../lib/launchSettled";
import { saveNoticedPreferences } from "../persistence/imperative";
import { appAtomRegistry } from "../state/atom-registry";
import { mobilePreferencesAtom } from "../state/preferences";
import { createHingeMemory } from "./hinge-memory";

export const { knownWithoutHinge, receiveLayoutMetrics } = createHingeMemory({
  modelId: Platform.OS === "ios" && Platform.isPad ? null : modelId,
  // I18nProvider draws nothing before the preferences are read, so the first render has them.
  savedModel: () => {
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    return AsyncResult.isSuccess(preferences)
      ? (preferences.value.hingelessDeviceModel ?? null)
      : undefined;
  },
  saveModel: (hingelessDeviceModel) =>
    void saveNoticedPreferences({ hingelessDeviceModel }).catch(() => undefined),
  isNarrow: () => Dimensions.get("window").width < 600,
  launchIsSettled,
  whenLaunchSettled,
  // Not `whenLaunchQuiet`, which also ends when the app is left: a hinge can still show up then.
  whenHingeDecided: whenLaunchQuietOnScreen,
});
