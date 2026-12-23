import * as NodeProcess from "node:process";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";

class StalledRenderingRecoveryError extends Schema.TaggedError<StalledRenderingRecoveryError>()(
  "StalledRenderingRecoveryError",
  {
    operation: Schema.Literals(["check-rendering", "restart-gpu-process"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Stalled rendering recovery failed during "${this.operation}".`;
  }
}

// Timers keep running while a stalled display link withholds animation frames. Five separate visible
// ticks outlast the pause of about three seconds that macOS adds after every display wake. A window
// that is covered after unlock is checked once it becomes visible.
const IS_RENDERING_STALLED = `new Promise((resolve) => {
  let visibleTicks = 0;
  const finish = (stalled) => {
    clearInterval(timer);
    cancelAnimationFrame(frame);
    resolve(stalled);
  };
  const timer = setInterval(() => {
    visibleTicks = document.visibilityState === "visible" ? visibleTicks + 1 : 0;
    if (visibleTicks === 5) finish(true);
  }, 1000);
  const frame = requestAnimationFrame(() => finish(false));
})`;

// Chromium counts each restart as a crash and forgives one every five minutes. At three it drops to
// software rendering until the app relaunches, so a check that follows a restart waits this long.
const RESTART_INTERVAL_MS = Duration.toMillis(Duration.minutes(5));
let nextRestartAt = 0;

/**
 * Chromium keeps reusing a CVDisplayLink that stopped ticking when the display woke, so reloading,
 * resizing, or hiding the window cannot redraw it. A new GPU process creates a working link.
 */
export const recoverStalledRendering = Effect.fn("desktop.window.recoverStalledRendering")(
  function* (window: Electron.BrowserWindow) {
    const electronApp = yield* ElectronApp.ElectronApp;
    yield* Effect.sleep(Math.max(0, nextRestartAt - (yield* Clock.currentTimeMillis)));
    if (window.isDestroyed()) return;
    const checkStalled = Effect.tryPromise({
      try: (): Promise<unknown> => window.webContents.executeJavaScript(IS_RENDERING_STALLED),
      catch: (cause) => new StalledRenderingRecoveryError({ operation: "check-rendering", cause }),
    });
    // While a pop-out holds throttling off, the page reads as visible even when minimized or hidden.
    const isHidden = () => window.isMinimized() || !window.isVisible();
    let wasHidden: boolean;
    do {
      wasHidden = isHidden();
      if ((yield* checkStalled) !== true || window.isDestroyed()) return;
    } while (wasHidden || isHidden());
    const gpu = (yield* electronApp.getAppMetrics).find((metric) => metric.type === "GPU");
    if (!gpu) return;
    yield* Effect.logWarning(
      "Window stopped drawing after display wake; restarting the GPU process",
    );
    yield* Effect.try({
      try: () => NodeProcess.kill(gpu.pid, "SIGTERM"),
      catch: (cause) =>
        new StalledRenderingRecoveryError({ operation: "restart-gpu-process", cause }),
    });
    nextRestartAt = (yield* Clock.currentTimeMillis) + RESTART_INTERVAL_MS;
  },
);
