import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsDrivePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

// Git Bash, which runs Claude Code's Bash tool on Windows, prints `C:\x` as `/c/x`.
const GIT_BASH_DRIVE_PATTERN = /^\/([a-zA-Z])(?:\/|$)/;

// POSIX treats an unmapped C:\path as relative. A bare C: has no root separator.
export const hasWindowsDriveRoot = (value: string) => value.length > 2 && isWindowsDrivePath(value);

// Maps a drive path written for the other side of a Windows host to this host's form.
// WSL mounts Windows drives under a configurable automount root, so only wslpath knows where.
// No WSL env check: servers started by systemd lack WSL_DISTRO_NAME, and off WSL the spawn just fails.
// Untraced: it runs for every chip path, and only drive paths on Linux spawn anything.
export const toHostDrivePath = Effect.fnUntraced(function* (requestedPath: string) {
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") {
    return requestedPath.replace(
      GIT_BASH_DRIVE_PATTERN,
      (_, drive: string) => `${drive.toUpperCase()}:/`,
    );
  }
  // spawn throws on a NUL byte instead of failing.
  if (!isWindowsDrivePath(requestedPath) || requestedPath.includes("\0")) return requestedPath;
  if (platform !== "linux") return requestedPath;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = yield* spawner
    .string(
      ChildProcess.make("wslpath", ["-u", requestedPath], {
        env: yield* HostProcess.Environment,
        stdin: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(
      Effect.timeout("1 second"),
      Effect.orElseSucceed(() => ""),
    );
  const linuxPath = output.endsWith("\n") ? output.slice(0, -1) : output;
  return linuxPath.startsWith("/") ? linuxPath : requestedPath;
});

// Whether `toHostDrivePath` can reach a drive path's file: on Linux, only when its translator
// maps a drive root, whatever the kernel calls itself.
export const opensWindowsDrivePaths = Effect.fn("opensWindowsDrivePaths")(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") return true;
  if (platform !== "linux") return false;
  return (yield* toHostDrivePath("C:\\")).startsWith("/");
});
