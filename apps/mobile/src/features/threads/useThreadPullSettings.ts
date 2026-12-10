import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_THREAD_PULL_SETTINGS,
  type ThreadPullSettings,
} from "@t3tools/client-runtime/thread-pull-settings";
import { AsyncResult } from "effect/reactivity";

import { mobilePreferencesAtom } from "../../state/preferences";

export function useThreadPullSettings(): ThreadPullSettings {
  const preferences = useAtomValue(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? (preferences.value.threadPull ?? DEFAULT_THREAD_PULL_SETTINGS)
    : DEFAULT_THREAD_PULL_SETTINGS;
}
