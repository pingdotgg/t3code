import { Debouncer } from "@tanstack/react-pacer";
import type { EnvironmentId } from "@t3tools/contracts";
import { clampHtmlRenderFitHeight, HTML_RENDER_MAX_FIT_HEIGHT } from "@t3tools/shared/htmlRender";
import * as Schema from "effect/Schema";

import { readLocalStorageValue, writeLocalStorageValue } from "~/hooks/useLocalStorage";

const STORAGE_KEY = "t3code:html-render-heights:v1";
const MAX_MEASUREMENTS = 200;
const Measurements = Schema.Array(Schema.Tuple([Schema.String, Schema.Int]));

const pending = new Map<string, number | undefined>();

function flush() {
  if (pending.size === 0) return;
  writeLocalStorageValue(
    STORAGE_KEY,
    (saved) =>
      [
        ...saved.filter(([key]) => !pending.has(key)),
        ...[...pending].flatMap(([key, height]) =>
          height === undefined ? [] : [[key, height] as const],
        ),
      ].slice(-MAX_MEASUREMENTS),
    [],
    Measurements,
    { keepRejected: true },
  );
  pending.clear();
}

const save = new Debouncer(flush, { wait: 500 });

export function renderHeightKey(environmentId: EnvironmentId, attachmentId: string, width: number) {
  return JSON.stringify([environmentId, attachmentId, Math.round(width)]);
}

/** An undefined height forgets the saved one. */
export function rememberRenderHeight(key: string, height: number | undefined) {
  pending.delete(key);
  pending.set(key, height === undefined ? undefined : clampHtmlRenderFitHeight(height));
  if (pending.size > MAX_MEASUREMENTS) pending.delete(pending.keys().next().value!);
  window.addEventListener("pagehide", flush, { once: true });
  save.maybeExecute();
}

export function readRenderHeights() {
  // A height at the cap may be left from a page that grew without end.
  const saved = readLocalStorageValue(STORAGE_KEY, [], Measurements).filter(
    ([, height]) => height < HTML_RENDER_MAX_FIT_HEIGHT,
  );
  return new Map([...saved.slice(-MAX_MEASUREMENTS), ...pending]);
}
