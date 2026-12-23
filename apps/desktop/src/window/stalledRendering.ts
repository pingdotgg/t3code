import * as NodeProcess from "node:process";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";

class StalledRenderingRecoveryError extends Schema.TaggedError<StalledRenderingRecoveryError>()(
  "StalledRenderingRecoveryError",
  { cause: Schema.Defect() },
) {}

// Timers keep running while a stalled display link withholds animation frames. Five separate visible
// ticks outlast the pause of about three seconds that macOS adds after every display wake. A window
// that is covered after unlock is checked once it becomes visible.
const IS_RENDERING_STALLED = `new Promise((resolve) => {
  let visibleTicks = 0;
  const finish = (stalled) => {
    clearInterval(timer);
    resolve(stalled);
  };
  const timer = setInterval(() => {
    visibleTicks = document.visibilityState === "visible" ? visibleTicks + 1 : 0;
    if (visibleTicks === 5) finish(true);
  }, 1000);
  requestAnimationFrame(() => finish(false));
})`;

/**
 * Chromium keeps reusing a CVDisplayLink that stopped ticking when the display woke, so reloading,
 * resizing, or hiding the window cannot redraw it. A new GPU process creates a working link.
 */
export const recoverStalledRendering = Effect.fn("desktop.window.recoverStalledRendering")(
  function* (
    window: Electron.BrowserWindow,
    getAppMetrics: Effect.Effect<ReadonlyArray<Electron.ProcessMetric>>,
  ) {
    const stalled: unknown = yield* Effect.tryPromise({
      try: () => window.webContents.executeJavaScript(IS_RENDERING_STALLED),
      catch: (cause) => new StalledRenderingRecoveryError({ cause }),
    });
    if (stalled !== true || window.isDestroyed() || !window.isVisible() || window.isMinimized())
      return;
    const gpu = (yield* getAppMetrics).find((metric) => metric.type === "GPU");
    if (!gpu) return;
    yield* Effect.logWarning(
      "Window stopped drawing after display wake; restarting the GPU process",
    );
    yield* Effect.try({
      try: () => NodeProcess.kill(gpu.pid, "SIGTERM"),
      catch: (cause) => new StalledRenderingRecoveryError({ cause }),
    });
  },
);
