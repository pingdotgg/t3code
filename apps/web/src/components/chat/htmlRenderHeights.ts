import { Debouncer } from "@tanstack/react-pacer";
import type { EnvironmentId } from "@t3tools/contracts";
import { clampHtmlRenderFitHeight } from "@t3tools/shared/htmlRender";
import * as Schema from "effect/Schema";

import { readLocalStorageValue, writeLocalStorageValue } from "~/hooks/useLocalStorage";

const STORAGE_KEY = "t3code:html-render-heights:v1";
const MAX_MEASUREMENTS = 200;
const Measurements = Schema.Array(Schema.Tuple([Schema.String, Schema.Int]));

// Kept after saving, so a browser that refuses storage still remembers them this session.
const measured = new Map<string, number>();

function flush() {
  if (measured.size === 0) return;
  writeLocalStorageValue(
    STORAGE_KEY,
    (saved) =>
      [...saved.filter(([key]) => !measured.has(key)), ...measured].slice(-MAX_MEASUREMENTS),
    [],
    Measurements,
  );
}

const save = new Debouncer(flush, { wait: 500 });

export function renderHeightKey(environmentId: EnvironmentId, attachmentId: string, width: number) {
  return JSON.stringify([environmentId, attachmentId, Math.round(width)]);
}

export function rememberRenderHeight(key: string, height: number) {
  measured.delete(key);
  measured.set(key, clampHtmlRenderFitHeight(height));
  if (measured.size > MAX_MEASUREMENTS) measured.delete(measured.keys().next().value!);
  window.addEventListener("pagehide", flush, { once: true });
  save.maybeExecute();
}

export function readRenderHeights() {
  const saved = readLocalStorageValue(STORAGE_KEY, [], Measurements);
  return new Map([...saved.slice(-MAX_MEASUREMENTS), ...measured]);
}
