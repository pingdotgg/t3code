import { Debouncer } from "@tanstack/react-pacer";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { clampHtmlRenderFitHeight, HTML_RENDER_MAX_FIT_HEIGHT } from "@t3tools/shared/htmlRender";
import * as Schema from "effect/Schema";

import { readLocalStorageValue, writeLocalStorageValue } from "~/hooks/useLocalStorage";

const STORAGE_KEY = "t3code:html-render-heights:v1";
const MAX_MEASUREMENTS = 200;
const Measurements = Schema.Array(Schema.Tuple([Schema.String, Schema.Int]));

const pending = new Map<string, number>();

/** A page at the cap may be growing without end, so its height is not worth reopening at. */
function mergeMeasurements(saved: ReadonlyArray<readonly [string, number]>) {
  return [...saved.filter(([key]) => !pending.has(key)), ...pending]
    .filter(([, height]) => height < HTML_RENDER_MAX_FIT_HEIGHT)
    .slice(-MAX_MEASUREMENTS);
}

function flush() {
  if (pending.size === 0) return;
  writeLocalStorageValue(STORAGE_KEY, mergeMeasurements, [], Measurements, { keepRejected: true });
  pending.clear();
}

const save = new Debouncer(flush, { wait: 500 });

export function renderHeightKey(environmentId: EnvironmentId, attachmentId: string, width: number) {
  return JSON.stringify([environmentId, attachmentId, Math.round(width)]);
}

export function rememberRenderHeight(key: string, height: number) {
  pending.delete(key);
  pending.set(key, clampHtmlRenderFitHeight(height));
  if (pending.size > MAX_MEASUREMENTS) pending.delete(pending.keys().next().value!);
  window.addEventListener("pagehide", flush, { once: true });
  save.maybeExecute();
}

export function readRenderHeights() {
  return new Map(mergeMeasurements(readLocalStorageValue(STORAGE_KEY, [], Measurements)));
}
