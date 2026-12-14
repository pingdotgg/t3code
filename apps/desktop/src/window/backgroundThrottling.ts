import type * as Electron from "electron";

type ThrottledContents = Pick<
  Electron.WebContents,
  "isDestroyed" | "getBackgroundThrottling" | "setBackgroundThrottling"
>;

type HoldReason = "frame-capture" | "thread-popouts" | "driven-guest" | `driven-guest:${number}`;

const holds = new WeakMap<
  ThrottledContents,
  { readonly reasons: Set<HoldReason>; readonly restore: boolean }
>();

/**
 * Keeps a hidden page running while `reason` needs it. Chromium has one throttling switch per
 * page, so each feature holds it by name. Throttling returns with the last hold, and only if a
 * hold turned it off.
 */
export function holdBackgroundThrottlingOff(
  contents: ThrottledContents,
  reason: HoldReason,
  held: boolean,
): void {
  if (contents.isDestroyed()) return;
  const current = holds.get(contents);
  if (held) {
    if (current) {
      current.reasons.add(reason);
      return;
    }
    const restore = contents.getBackgroundThrottling();
    if (restore) contents.setBackgroundThrottling(false);
    holds.set(contents, { reasons: new Set([reason]), restore });
    return;
  }
  if (!current?.reasons.delete(reason) || current.reasons.size > 0) return;
  holds.delete(contents);
  if (current.restore) contents.setBackgroundThrottling(true);
}
