import * as ArchPacman from "@t3tools/shared/archPacman";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ServerSelfUpdateError } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as ProcessRunner from "../processRunner.ts";

export const isPackagedCli = Effect.fn("ArchPacman.isPackagedCli")(function* () {
  if ((yield* HostProcess.Platform) !== "linux") return false;
  const executable = yield* HostProcess.ExecutablePath;
  if (executable === "/opt/akcode-cli/t3") return true;
  // A system Node binary is often owned by pacman even when the CLI is a checkout.
  return (yield* HostProcess.IsExecutable) && (yield* ArchPacman.ownsExecutable());
});

export const isPackagedService = Effect.fn("ArchPacman.isPackagedService")(function* () {
  if (!(yield* isPackagedCli())) return false;
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString("/proc/self/cgroup").pipe(
    Effect.map((groups) => groups.split("\n").some((group) => group.endsWith("/akcode.service"))),
    Effect.orElseSucceed(() => false),
  );
});

export const upgradeService = Effect.fn("ArchPacman.upgradeService")(function* (
  targetVersion: string,
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const restartError =
    "Could not restart the AK Code service. Run `systemctl --user restart akcode.service`.";
  const systemctl = (args: readonly string[]) =>
    runner.run({ command: "systemctl", args: ["--user", ...args], timeout: "10 seconds" }).pipe(
      Effect.mapError((cause) => new ServerSelfUpdateError({ reason: restartError, cause })),
      Effect.filterOrFail(
        (result) => result.code === 0,
        () => new ServerSelfUpdateError({ reason: restartError }),
      ),
    );
  const main = yield* systemctl(["show", "--property=MainPID", "--value", "akcode.service"]);
  if (main.stdout.trim() !== String(process.pid)) {
    return yield* new ServerSelfUpdateError({
      reason: "This process does not own akcode.service. Run `akcode update` on the server.",
    });
  }
  yield* ArchPacman.upgrade("server", targetVersion).pipe(
    Effect.mapError((cause) => new ServerSelfUpdateError({ reason: cause.message, cause })),
  );
  yield* systemctl(["--no-block", "restart", "akcode.service"]);
});
