import * as Effect from "effect/Effect";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";

/** Tells when the screen locks and unlocks, and at once if it already is. */
export const watch = Effect.fn("TandemScreenLock.watch")(function* (
  onChange: (isLocked: boolean) => void,
) {
  const electronApp = yield* ElectronApp.ElectronApp;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  yield* electronApp.whenReady;
  yield* powerMonitor.onSimpleEvent("lock-screen", () => onChange(true));
  yield* powerMonitor.onSimpleEvent("unlock-screen", () => onChange(false));
  if ((yield* powerMonitor.getSystemIdleState(1)) === "locked") onChange(true);
});
