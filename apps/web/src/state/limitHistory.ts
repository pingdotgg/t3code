// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import {
  EMPTY_HISTORY,
  LimitHistorySchema,
  historyReader,
  recordLimitHistory,
} from "@t3tools/client-runtime/state/limitHistory";
import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";

const STORAGE_KEY = "t3code:limit-history:v1";
/** Providers only say what is left now, so the past is kept as it is reported. */
export function startLimitHistory() {
  appAtomRegistry.subscribe(
    environmentPresentations.presentationsWithProvidersAtom,
    (presentations) => {
      try {
        const history = readLocalStorageValue(STORAGE_KEY, EMPTY_HISTORY, LimitHistorySchema);
        const next = recordLimitHistory(history, presentations);
        if (next !== history)
          writeLocalStorageValue(STORAGE_KEY, next, EMPTY_HISTORY, LimitHistorySchema);
      } catch (error) {
        console.error("Could not record limit history.", error);
      }
    },
    { immediate: true },
  );
}

export function useLimitHistory() {
  const [history] = useLocalStorage(STORAGE_KEY, EMPTY_HISTORY, LimitHistorySchema);
  return historyReader(history);
}
