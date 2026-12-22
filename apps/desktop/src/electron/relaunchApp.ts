// oxlint-disable effecttsgo/node-builtin-import -- The helper has to outlive this process.
import * as NodeChildProcess from "node:child_process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Electron from "electron";

// Electron holds the AppImage runtime's keepalive pipe and some files without O_CLOEXEC; a
// relaunched AppImage inherits them, so old runtimes and FUSE mounts never exit. bash (AppRun
// already needs it; dash cannot close multi-digit fds) closes them before exec'ing the AppImage.
// -p skips BASH_ENV and exported functions in the helper only; the AppImage still receives both.
export const CLOSE_INHERITED_FDS_THEN_EXEC =
  'for fd in /proc/self/fd/*; do fd=${fd##*/}; case $fd in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" ;; esac; done; exec "$@"';

const WAIT_FOR_EXIT = 'while kill -0 "$1" 2>/dev/null; do sleep 0.1; done; shift; ';

/**
 * Starts the app again once this process has exited. On Linux, Electron's own relaunch sets
 * no_new_privs on the new process for good, so pkexec fails and it can't install a .deb update.
 * An AppImage needs no pkexec and keeps Electron's relauncher, which also keeps its image mounted.
 */
export const relaunchApp = (options: Electron.RelaunchOptions = {}): void => {
  if (HostProcess.Platform.defaultValue() !== "linux" || process.env.APPIMAGE) {
    Electron.app.relaunch(options);
    return;
  }
  const helper = NodeChildProcess.spawn(
    "bash",
    [
      "-p",
      "-c",
      WAIT_FOR_EXIT + CLOSE_INHERITED_FDS_THEN_EXEC,
      "t3code-relaunch",
      String(process.pid),
      options.execPath ?? process.execPath,
      ...(options.args ?? process.argv.slice(1)),
    ],
    { detached: true, stdio: "ignore" },
  );
  // A missing bash is reported again as an event, which would otherwise throw.
  helper.once("error", () => undefined);
  if (helper.pid === undefined) Electron.app.relaunch(options);
  helper.unref();
};
