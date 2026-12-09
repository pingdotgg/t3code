import type * as Electron from "electron";

const holds = new WeakMap<Electron.WebContents, Set<string>>();

/**
 * Keeps a hidden page running while `reason` needs it. Chromium has one throttling switch per
 * page, so each feature holds it by name and throttling returns when the last hold is released.
 */
export function holdBackgroundThrottlingOff(
  contents: Electron.WebContents,
  reason: "frame-capture" | "thread-popouts" | "initial-reveal",
  held: boolean,
): void {
  const reasons = holds.get(contents) ?? new Set<string>();
  holds.set(contents, reasons);
  if (held) reasons.add(reason);
  else reasons.delete(reason);
  contents.setBackgroundThrottling(reasons.size === 0);
}
