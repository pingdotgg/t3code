import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { createHasWrappedYearAtom } from "@t3tools/client-runtime/state/wrapped-notice";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { environmentThreadShells, olderSettledThreads } from "./threads";

const hasWrappedYearAtom = createHasWrappedYearAtom({
  threadShellsAtom: environmentThreadShells.threadShellsAtom,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  olderSettledAtom: olderSettledThreads.olderSettledAtom,
});

export function markWrappedOpened() {
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, { openedWrapped2026: true });
}

export function useWrappedUnopened() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const hasYear = useAtomValue(hasWrappedYearAtom);
  return (
    hasYear && AsyncResult.isSuccess(preferences) && preferences.value.openedWrapped2026 !== true
  );
}
