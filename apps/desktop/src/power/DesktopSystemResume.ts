import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { SYSTEM_RESUMED_CHANNEL } from "../ipc/channels.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";

export class DesktopSystemResume extends Context.Service<DesktopSystemResume, {}>()(
  "@t3tools/desktop/power/DesktopSystemResume",
) {}

/** @public */
export const make = Effect.gen(function* () {
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const ssh = yield* DesktopSshEnvironment.DesktopSshEnvironment;
  const windows = yield* ElectronWindow.ElectronWindow;
  // A burst of resumes needs one repair pass: the pass reads the current state of every forward.
  const resumes = yield* Queue.sliding<void>(1);

  // Repair first so the renderer's reconnect finds no dead forward to reuse.
  const onResume = Effect.fn("DesktopSystemResume.onResume")(function* () {
    yield* ssh.revalidateTunnels;
    const main = yield* windows.main;
    if (Option.isNone(main)) return;
    yield* Effect.sync(() => main.value.webContents.send(SYSTEM_RESUMED_CHANNEL));
  });

  yield* powerMonitor.onSimpleEvent("resume", () => {
    Queue.offerUnsafe(resumes, undefined);
  });
  yield* Effect.forever(
    Queue.take(resumes).pipe(
      Effect.flatMap(() => onResume()),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) =>
          Effect.logWarning("Failed to handle system resume", { cause: Cause.pretty(cause) }),
      ),
    ),
  ).pipe(Effect.forkScoped);

  return DesktopSystemResume.of({});
});

export const layer = Layer.effect(DesktopSystemResume, make);
