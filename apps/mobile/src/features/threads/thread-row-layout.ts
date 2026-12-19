import { useAtomValue } from "@effect/atom-react";
import { mobileThreadRowLayouts } from "@t3tools/client-runtime/thread-row-layout";
import { DEFAULT_THREAD_SWIPES } from "@t3tools/client-runtime/state/thread-list";
import { AsyncResult } from "effect/reactivity";
import { useMemo } from "react";

import { mobilePreferencesAtom } from "../../state/preferences";

export function useThreadRowLayouts() {
  const regular = useAtomValue(mobilePreferencesAtom, (result) =>
    AsyncResult.isSuccess(result) ? result.value.threadRowLayout : undefined,
  );
  const grouped = useAtomValue(mobilePreferencesAtom, (result) =>
    AsyncResult.isSuccess(result) ? result.value.groupedThreadRowLayout : undefined,
  );
  const useLayout = useAtomValue(mobilePreferencesAtom, (result) =>
    AsyncResult.isSuccess(result) ? result.value.groupedThreadRowsUseLayout : undefined,
  );
  return useMemo(
    () => mobileThreadRowLayouts(regular, grouped, useLayout),
    [regular, grouped, useLayout],
  );
}

export function useThreadSwipes() {
  return useAtomValue(mobilePreferencesAtom, (preferences) =>
    AsyncResult.isSuccess(preferences)
      ? (preferences.value.threadSwipes ?? DEFAULT_THREAD_SWIPES)
      : DEFAULT_THREAD_SWIPES,
  );
}
