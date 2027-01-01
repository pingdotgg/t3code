import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { threadKey } from "./entities.ts";

// Rows come in throughout a scroll, so this starts once the list is at rest.
const ROWS_AT_REST_MS = 150;

/**
 * Asks `save` for each thread the user scrolled to, one at a time per environment, once its row
 * stays on screen, so that an older thread opens from a saved copy. The row shown last goes first:
 * at the end of a scroll, earlier ones may have left the screen. Each thread is asked for once.
 */
export function createShownThreadPages(save: (ref: ScopedThreadRef) => Promise<unknown>) {
  const shown = new Map<string, ScopedThreadRef>();
  const asked = new Set<string>();
  const saving = new Set<EnvironmentId>();
  let rest: ReturnType<typeof setTimeout> | undefined;
  const saveNext = () => {
    for (const [key, ref] of [...shown].reverse()) {
      if (asked.has(key) || saving.has(ref.environmentId)) continue;
      asked.add(key);
      saving.add(ref.environmentId);
      void save(ref).finally(() => {
        saving.delete(ref.environmentId);
        if (rest === undefined) saveNext();
      });
    }
  };
  return {
    /** Call when a scroll brings in a thread's row. Returns the release for when the row leaves. */
    show: (ref: ScopedThreadRef): (() => void) => {
      const key = threadKey(ref);
      shown.delete(key);
      shown.set(key, ref);
      if (!asked.has(key)) {
        clearTimeout(rest);
        // oxlint-disable-next-line effecttsgo/global-timers -- row mounts run outside an Effect runtime
        rest = setTimeout(() => {
          rest = undefined;
          saveNext();
        }, ROWS_AT_REST_MS);
      }
      return () => {
        if (shown.get(key) === ref) shown.delete(key);
      };
    },
  };
}
