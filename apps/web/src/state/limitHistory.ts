import type { LimitSample } from "@t3tools/shared/limitForecast";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import * as Schema from "effect/Schema";

import {
  getLocalStorageItem,
  useLocalStorage,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";

const STORAGE_KEY = "t3code:limit-history:v1";
const MINUTE = 60_000;
/** Longer than any view shows, plus the hours its first rate averages over. */
const KEPT = 21 * 24 * 60;
const SPACING = 10;

// [minute read, percent left, minute it resets or 0]: a busy fortnight stays in the tens of kilobytes.
const Reading = Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]);
const LimitHistorySchema = Schema.Record(Schema.String, Schema.Array(Reading));
type LimitHistory = typeof LimitHistorySchema.Type;
type Reading = typeof Reading.Type;
const EMPTY: LimitHistory = {};

const limitHistoryKey = (accountKey: string, windowId: string) => `${accountKey} ${windowId}`;

/** Adds a reading, or moves the last one along while nothing changes. Null when there is nothing new. */
function withReading(readings: readonly Reading[], next: Reading): readonly Reading[] | null {
  const last = readings.at(-1);
  if (last && next[0] <= last[0]) return null;
  const same = (a: Reading | undefined, b: Reading) =>
    a !== undefined && a[1] === b[1] && Math.abs(a[2] - b[2]) <= 2;
  const isRefill = last !== undefined && next[1] > last[1];
  if (last && !isRefill && next[0] - last[0] < SPACING) return null;
  const kept = readings.filter(([minute]) => next[0] - minute <= KEPT);
  return same(last, next) && same(readings.at(-2), next)
    ? [...kept.slice(0, -1), next]
    : [...kept, next];
}

/** Providers only say what is left now, so the past is kept as it is reported. */
export function startLimitHistory() {
  appAtomRegistry.subscribe(
    environmentPresentations.presentationsWithProvidersAtom,
    (presentations) => {
      try {
        const history = getLocalStorageItem(STORAGE_KEY, LimitHistorySchema) ?? EMPTY;
        const changed: Record<string, readonly Reading[]> = {};
        for (const { key, limits } of collectLimitAccounts(presentations)) {
          for (const window of limits.windows) {
            const at = limitHistoryKey(key, window.id);
            const readings = withReading(history[at] ?? [], [
              Math.round(Date.parse(limits.checkedAt) / MINUTE),
              Math.round((100 - window.usedPercent) * 10) / 10,
              window.resetsAt ? Math.round(Date.parse(window.resetsAt) / MINUTE) : 0,
            ]);
            if (readings) changed[at] = readings;
          }
        }
        if (Object.keys(changed).length > 0)
          writeLocalStorageValue(
            STORAGE_KEY,
            { ...history, ...changed },
            EMPTY,
            LimitHistorySchema,
          );
      } catch (error) {
        console.error("Could not record limit history.", error);
      }
    },
    { immediate: true },
  );
}

export function useLimitHistory() {
  const [history] = useLocalStorage(STORAGE_KEY, EMPTY, LimitHistorySchema);
  return (accountKey: string, windowId: string): readonly LimitSample[] =>
    (history[limitHistoryKey(accountKey, windowId)] ?? []).map(([minute, remaining, reset]) => ({
      at: minute * MINUTE,
      remaining,
      resetsAt: reset === 0 ? null : reset * MINUTE,
    }));
}
