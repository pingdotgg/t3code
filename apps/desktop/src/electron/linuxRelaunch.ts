// oxlint-disable effecttsgo/node-builtin-import -- Also called from electron-updater's synchronous install callback.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { CLOSE_INHERITED_FDS_THEN_EXEC } from "./appImageRelaunch.ts";

// Node closes the pipe while Electron is still shutting down, so EOF alone is too early: also wait
// until this process ($1) is gone or a zombie. Not $PPID: if bash starts after the exit, that is
// whichever process adopted it. The pipe spares polling through a long quit.
const WAIT_FOR_EXIT_THEN_EXEC = `read -r; exec </dev/null; while IFS= read -r stat < "/proc/$1/stat"; do case \${stat##*) } in [ZX]*) break ;; esac; sleep 0.05; done; shift; ${CLOSE_INHERITED_FDS_THEN_EXEC}`;

// The mount this process runs from is gone once it exits. APPIMAGE alone proves nothing: a parent
// terminal or a channel switch can leak another app's.
const outsideAppImageMount = (execPath: string): string => {
  const { APPIMAGE, APPDIR } = process.env;
  if (!APPIMAGE || !APPDIR) return execPath;
  try {
    return execPath.startsWith(`${NodeFS.realpathSync(APPDIR)}/`) ? APPIMAGE : execPath;
  } catch {
    return execPath;
  }
};

/**
 * Starts `execPath` once this process has exited. Electron's own Linux relauncher sets no_new_privs,
 * which every descendant keeps, so pkexec updates and sudo in terminals fail after it.
 * Returns false when the helper could not start.
 */
export const relaunchOnLinux = (execPath: string, args: ReadonlyArray<string>): boolean => {
  const helper = NodeChildProcess.spawn(
    "bash",
    [
      "-p",
      "-c",
      WAIT_FOR_EXIT_THEN_EXEC,
      "t3code-relaunch",
      String(process.pid),
      outsideAppImageMount(execPath),
      ...args,
    ],
    { detached: true, stdio: ["pipe", "ignore", "ignore"] },
  );
  helper.on("error", () => undefined);
  helper.unref();
  return helper.pid !== undefined;
};
