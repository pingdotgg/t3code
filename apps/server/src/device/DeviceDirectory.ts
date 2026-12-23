import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

// agent-device refuses state below a folder others can write to, and umask 002 creates ~/.t3 so.
// A custom or linked base directory may be shared on purpose; agent-device's refusal names it.
const closeDefaultBaseDirectory = Effect.fn("DeviceDirectory.closeDefaultBase")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((yield* HostProcess.Platform) === "win32") return;
  if (baseDir !== path.join(yield* HostProcess.HomeDirectory, ".t3")) return;
  const info = yield* fs.lstat(baseDir);
  if (info.type !== "Directory" || (info.mode & 0o022) === 0) return;
  yield* fs.chmod(baseDir, info.mode & 0o7755);
});

// The daemon checks every ancestor. mkdir mode leaves existing directories unchanged.
export const ensureDeviceDirectory = Effect.fn("DeviceDirectory.ensure")(function* (
  stateDir: string,
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!path.normalize(directory).startsWith(path.join(stateDir, "device") + path.sep))
    return yield* PlatformError.badArgument({
      module: "DeviceDirectory",
      method: "ensure",
      description: "Invalid device state path",
    });
  yield* closeDefaultBaseDirectory(path.dirname(stateDir)).pipe(Effect.ignore);
  let current = stateDir;
  for (const part of path.relative(stateDir, directory).split(path.sep)) {
    current = path.join(current, part);
    yield* fs.makeDirectory(current, { recursive: true, mode: 0o700 });
    if ((yield* HostProcess.Platform) === "win32") continue;
    const info = yield* fs.lstat(current);
    if (info.type !== "Directory")
      return yield* PlatformError.badArgument({
        module: "DeviceDirectory",
        method: "ensure",
        description: "Expected a device state directory",
      });
    if ((info.mode & 0o777) !== 0o700) yield* fs.chmod(current, 0o700);
  }
});
