import { clampHtmlRenderFitHeight } from "@t3tools/shared/htmlRender";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { readStoredText, storedJson } from "../../lib/storage.ts";

// apps/web's htmlRenderHeights: the height each render's page measured at a width, kept across
// reloads in apps/web's own key, so a remounted frame opens at it before its page loads.
const MAX_MEASUREMENTS = 200;
const stored = storedJson(
  "t3code:html-render-heights:v1",
  Schema.Array(Schema.Tuple([Schema.String, Schema.Int])),
);

const pending = new Map<string, number>();
let saveTimer: ReturnType<typeof setTimeout> | undefined;

function flush() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  if (pending.size === 0) return;
  const saved = stored.read();
  // A value this build can't read is left as it is, as apps/web's keepRejected.
  if (Option.isNone(saved) && readStoredText(stored.key) !== null) return pending.clear();
  const kept = Option.getOrElse(saved, () => []).filter(([key]) => !pending.has(key));
  stored.write([...kept, ...pending].slice(-MAX_MEASUREMENTS));
  pending.clear();
}

export const renderHeightKey = (environmentId: string, attachmentId: string, width: number) =>
  JSON.stringify([environmentId, attachmentId, Math.round(width)]);

export function rememberRenderHeight(key: string, height: number) {
  pending.delete(key);
  pending.set(key, clampHtmlRenderFitHeight(height));
  if (pending.size > MAX_MEASUREMENTS) {
    const oldest = pending.keys().next();
    if (!oldest.done) pending.delete(oldest.value);
  }
  if (saveTimer === undefined) {
    window.addEventListener("pagehide", flush, { once: true });
    saveTimer = setTimeout(flush, 500);
  }
}

export function rememberedRenderHeight(key: string): number | undefined {
  return (
    pending.get(key) ??
    new Map(Option.getOrElse(stored.read(), () => []).slice(-MAX_MEASUREMENTS)).get(key)
  );
}
