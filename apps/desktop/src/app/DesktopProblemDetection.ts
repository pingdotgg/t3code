/**
 * Turns what the desktop sees go wrong into spooled problems, and tells the page each time so it
 * can offer "Report a problem" (docs/internals/25_problem-reports.md).
 */
import type * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import * as ElectronApp from "../electron/ElectronApp.ts";

import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopProblemSpool from "./DesktopProblemSpool.ts";

/** The menu action the page hears when a problem was spooled. */
export const PROBLEM_DETECTED_ACTION = "problem-detected";
/** Help → Report a Problem…. */
export const REPORT_PROBLEM_ACTION = "report-problem";

/** A window that stays unresponsive this long is a hang; shorter stalls are not reported. */
export const HANG_AFTER = "10 seconds";

/** Renderer exits that are not a problem the person hit. */
const QUIET_RENDERER_EXITS: ReadonlySet<string> = new Set(["clean-exit"]);

export const listen = Effect.gen(function* () {
  const spool = yield* DesktopProblemSpool.DesktopProblemSpool;
  const rendererHistory = yield* DesktopRendererHistory.DesktopRendererHistory;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronApp = yield* ElectronApp.ElectronApp;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  yield* Effect.addFinalizer(() => spool.endSession);
  yield* spool.startSession;

  yield* spool.detected.pipe(
    Stream.runForEach(() =>
      desktopWindow
        .dispatchMenuAction(PROBLEM_DETECTED_ACTION, { reveal: false })
        .pipe(Effect.ignore),
    ),
    Effect.forkScoped,
  );

  yield* rendererHistory.mainRendererGone.pipe(
    Stream.filter((reason) => !QUIET_RENDERER_EXITS.has(reason)),
    Stream.runForEach((reason) =>
      spool.record({
        kind: "crash",
        crash: { process: "renderer", reason, exitCode: null, frames: [] },
      }),
    ),
    Effect.forkScoped,
  );

  // One record per hang: a timer starts when a window stops responding and is cancelled if it
  // answers again first.
  yield* electronApp.on(
    "browser-window-created",
    (_event: Electron.Event, window: Electron.BrowserWindow) => {
      let pending: Fiber.Fiber<unknown> | undefined;
      const cancel = () => {
        if (pending !== undefined) runFork(Fiber.interrupt(pending));
        pending = undefined;
      };
      window.on("unresponsive", () => {
        if (pending !== undefined) return;
        pending = runFork(
          Effect.sleep(HANG_AFTER).pipe(
            Effect.andThen(
              spool.record({
                kind: "hang",
                crash: { process: "renderer", reason: "unresponsive", exitCode: null, frames: [] },
              }),
            ),
          ),
        );
      });
      window.on("responsive", cancel);
      window.on("closed", cancel);
    },
  );
}).pipe(Effect.withSpan("desktop.problemDetection.listen"));
