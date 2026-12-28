import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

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
