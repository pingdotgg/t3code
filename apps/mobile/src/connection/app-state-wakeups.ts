import { Wakeups } from "@t3tools/client-runtime/connection";

export type MobileApplicationActiveWakeup = Wakeups.MeasuredApplicationActiveWakeup;

export function mobileApplicationActiveWakeup(
  backgroundedAtMs: number | null,
  activeAtMs: number,
): MobileApplicationActiveWakeup | null {
  // iOS goes inactive without suspending for Control Center, alerts, and the app switcher.
  if (backgroundedAtMs === null) return null;
  return Wakeups.classifyApplicationActiveWakeup(activeAtMs - backgroundedAtMs);
}
