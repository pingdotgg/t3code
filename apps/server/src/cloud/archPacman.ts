import * as HostProcess from "@t3tools/shared/HostProcess";
import { ServerSelfUpdateError } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import { isExactServiceVersion } from "./serviceProtocol.ts";

export const AKCODE_ACTIVE_VERSION_FILE = "akcode-active-version";

export const activeVersionPath = (path: Path.Path, baseDir: string) =>
  path.join(baseDir, "runtime", AKCODE_ACTIVE_VERSION_FILE);

export const readActiveAkcodeVersion = Effect.fn("ArchPacman.readActiveAkcodeVersion")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const raw = yield* fs
    .readFileString(activeVersionPath(path, baseDir))
    .pipe(Effect.orElseSucceed(() => ""));
  const trimmed = raw.trim();
  return isExactServiceVersion(trimmed) ? trimmed : undefined;
});

export const writeActiveAkcodeVersion = Effect.fn("ArchPacman.writeActiveAkcodeVersion")(function* (
  baseDir: string,
  version: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = activeVersionPath(path, baseDir);
  const tmp = `${target}.tmp.${process.pid}`;
  yield* fs.makeDirectory(path.dirname(target), { recursive: true });
  yield* fs.writeFileString(tmp, `${version}\n`);
  yield* fs.rename(tmp, target);
});

export const hasAkcodeWrapper = Effect.fn("ArchPacman.hasAkcodeWrapper")(function* () {
  if ((yield* HostProcess.Platform) !== "linux") return false;
  const fs = yield* FileSystem.FileSystem;
  return (
    (yield* fs.exists("/opt/akcode-cli/t3").pipe(Effect.orElseSucceed(() => false))) ||
    (yield* fs.exists("/usr/bin/akcode").pipe(Effect.orElseSucceed(() => false)))
  );
});

/** True when this process runs inside the user's `akcode.service` systemd unit. */
export const isAkcodeUserService = Effect.fn("ArchPacman.isAkcodeUserService")(function* () {
  if ((yield* HostProcess.Platform) !== "linux") return false;
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString("/proc/self/cgroup").pipe(
    Effect.map((groups) => groups.split("\n").some((group) => group.endsWith("/akcode.service"))),
    Effect.orElseSucceed(() => false),
  );
});

export const isAkcodeUserServiceActive = Effect.fn("ArchPacman.isAkcodeUserServiceActive")(
  function* () {
    if ((yield* HostProcess.Platform) !== "linux") return false;
    const runner = yield* ProcessRunner.ProcessRunner;
    return yield* runner
      .run({
        command: "systemctl",
        args: ["--user", "is-active", "--quiet", "akcode.service"],
        timeout: "5 seconds",
      })
      .pipe(
        Effect.map((result) => result.code === 0),
        Effect.orElseSucceed(() => false),
      );
  },
);

export const restartAkcodeUserService = Effect.fn("ArchPacman.restartAkcodeUserService")(
  function* () {
    const runner = yield* ProcessRunner.ProcessRunner;
    const restartError =
      "Could not restart the AK Code service. Run `systemctl --user restart akcode.service`.";
    return yield* runner
      .run({
        command: "systemctl",
        args: ["--user", "--no-block", "restart", "akcode.service"],
        timeout: "10 seconds",
      })
      .pipe(
        Effect.mapError((cause) => new ServerSelfUpdateError({ reason: restartError, cause })),
        Effect.filterOrFail(
          (result) => result.code === 0,
          () => new ServerSelfUpdateError({ reason: restartError }),
        ),
        Effect.asVoid,
      );
  },
);

/**
 * Activate a pre-downloaded, verified user-space runtime in `~/.t3/runtime/versions/<ver>`
 * for `akcode.service` without requiring sudo or Pacman, then restart the user unit.
 */
export const activateAkcodeService = Effect.fn("ArchPacman.activateAkcodeService")(
  function* (input: {
    readonly baseDir: string;
    readonly targetVersion: string;
    readonly onHandoffAccepted?: () => Effect.Effect<void>;
  }) {
    const runner = yield* ProcessRunner.ProcessRunner;
    const restartError =
      "Could not restart the AK Code service. Run `systemctl --user restart akcode.service`.";
    const main = yield* runner
      .run({
        command: "systemctl",
        args: ["--user", "show", "--property=MainPID", "--value", "akcode.service"],
        timeout: "10 seconds",
      })
      .pipe(
        Effect.mapError((cause) => new ServerSelfUpdateError({ reason: restartError, cause })),
        Effect.filterOrFail(
          (result) => result.code === 0,
          () => new ServerSelfUpdateError({ reason: restartError }),
        ),
      );
    if (main.stdout.trim() !== String(process.pid)) {
      return yield* new ServerSelfUpdateError({
        reason: "This process does not own akcode.service. Run `akcode update` on the server.",
      });
    }
    yield* writeActiveAkcodeVersion(input.baseDir, input.targetVersion).pipe(
      Effect.mapError(
        (cause) =>
          new ServerSelfUpdateError({
            reason: `Could not record active AK Code version ${input.targetVersion}.`,
            cause,
          }),
      ),
    );
    if (input.onHandoffAccepted) {
      yield* input.onHandoffAccepted();
    }
    yield* restartAkcodeUserService();
  },
);
