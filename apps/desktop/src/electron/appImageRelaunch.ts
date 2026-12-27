// oxlint-disable effecttsgo/node-builtin-import -- Restarts before Electron is ready, also from a thread without an Effect runtime.
import * as NodeChildProcess from "node:child_process";

// Electron holds the AppImage runtime's keepalive pipe and some files without O_CLOEXEC; a
// relaunched AppImage inherits them, so old runtimes and FUSE mounts never exit. bash (AppRun
// already needs it; dash cannot close multi-digit fds) closes them before exec'ing the AppImage.
// -p skips BASH_ENV and exported functions in the helper only; the AppImage still receives both.
export const CLOSE_INHERITED_FDS_THEN_EXEC =
  'for fd in /proc/self/fd/*; do fd=${fd##*/}; case $fd in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" ;; esac; done; exec "$@"';

/** Starts the app on X11 once this process has exited. Without a `pid`, nothing was started. */
export function spawnOnX11AfterExit(args: ReadonlyArray<string>): NodeChildProcess.ChildProcess {
  // The new instance needs this one's profile lock, so bash waits for the pipe to close.
  const child = NodeChildProcess.spawn(
    "bash",
    [
      "-p",
      "-c",
      `read -r; exec </dev/null; ${CLOSE_INHERITED_FDS_THEN_EXEC}`,
      "t3code",
      process.env.APPIMAGE || process.execPath,
      "--ozone-platform=x11",
      ...args.filter((arg) => !/^--?ozone-platform=/.test(arg)),
    ],
    { detached: true, stdio: ["pipe", "inherit", "inherit"] },
  );
  child.on("error", () => undefined);
  return child;
}
