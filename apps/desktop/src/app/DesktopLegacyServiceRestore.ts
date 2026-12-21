import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import { RESTORE_SERVICE_MARKER } from "./LegacyInstallMigration.ts";

const { logInfo, logWarning } = makeComponentLogger("desktop-legacy-service");

/**
 * The first-launch migration removed the old background service: install it again under The
 * Hub's label. The marker stays until an install succeeds, so a failure retries next launch.
 */
export const restoreLegacyService = Effect.fn("DesktopLegacyServiceRestore.restore")(function* <
  R,
>(input: { readonly baseDir: string; readonly installService: Effect.Effect<boolean, never, R> }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const marker = path.join(input.baseDir, RESTORE_SERVICE_MARKER);
  if (!(yield* fs.exists(marker).pipe(Effect.orElseSucceed(() => false)))) return "none" as const;
  if (!(yield* input.installService)) {
    yield* logWarning("could not reinstall the background service; retrying next launch");
    return "failed" as const;
  }
  yield* fs.remove(marker).pipe(Effect.ignore);
  yield* logInfo("reinstalled the background service under The Hub's label");
  return "restored" as const;
});

/** Runs `<cli> service install` through the app's own launcher, as people do from a terminal. */
const installServiceWithCli = Effect.gen(function* () {
  const shim = yield* DesktopCliShim.install;
  if (Option.isNone(shim)) return false;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(shim.value, ["service", "install"], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          forceKillAfter: "5 seconds",
        }),
      );
      return (yield* handle.exitCode.pipe(Effect.timeout("10 minutes"))) === 0;
    }),
  ).pipe(Effect.orElseSucceed(() => false));
});

export const restoreOnStartup = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  // A launch that kept the legacy home (T3CODE_HOME) waits for the move, so the service gets the new home.
  if (!environment.isPackaged || Option.isSome(environment.configuredT3Home)) return "none";
  return yield* restoreLegacyService({
    baseDir: environment.baseDir,
    installService: installServiceWithCli,
  });
});
