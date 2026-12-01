// @effect-diagnostics nodeBuiltinImport:off -- The relaunch helper must outlive this process, so it is a plain detached child.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

// Electron holds the AppImage runtime's keepalive pipe and some files without O_CLOEXEC; a
// relaunched app inherits them, so old runtimes and FUSE mounts never exit. bash (AppRun
// already needs it; dash cannot close multi-digit fds) closes them before exec'ing the app.
const CLOSE_INHERITED_FDS =
  'for fd in /proc/self/fd/*; do fd=${fd##*/}; case $fd in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" ;; esac; done';

export const CLOSE_INHERITED_FDS_THEN_EXEC = `${CLOSE_INHERITED_FDS}; exec "$@"`;

// stdin is a pipe this process holds open, so it reaches EOF only once this process has exited
// and released the single-instance lock. Unlike a pid check, that can't match a reused pid.
const WAIT_FOR_EXIT_THEN_EXEC = `while read -r _; do :; done; ${CLOSE_INHERITED_FDS}; exec "$@" </dev/null`;

/** An AppImage's mount goes away with this process, so relaunch the image itself. */
export const linuxRelaunchTarget = (execPath: string, env: NodeJS.ProcessEnv): string => {
  const appImage = env.APPIMAGE?.trim();
  const appDir = env.APPDIR?.trim();
  if (!appImage || !appDir || !NodePath.isAbsolute(appDir)) return execPath;
  const inside = NodePath.relative(appDir, execPath);
  return inside && !inside.startsWith("..") ? appImage : execPath;
};

/**
 * Starts `execPath` once this process exits. Electron's `app.relaunch()` starts its Linux
 * relauncher with Chromium's default launch options, which set PR_SET_NO_NEW_PRIVS; the new app
 * and everything it starts inherit it, so sudo, pkexec and snaps fail (electron/electron#41463).
 * Node's spawn does not set it. Returns undefined when the helper could not start.
 */
export const spawnRelaunchAfterExit = (
  execPath: string,
  args: ReadonlyArray<string>,
): NodeChildProcess.ChildProcess | undefined => {
  const child = NodeChildProcess.spawn(
    "bash",
    ["-p", "-c", WAIT_FOR_EXIT_THEN_EXEC, "t3code-relaunch", execPath, ...args],
    { detached: true, stdio: ["pipe", "ignore", "ignore"] },
  );
  // A failed spawn has no pid and reports its error asynchronously.
  child.once("error", () => undefined);
  if (child.pid === undefined) return undefined;
  child.unref();
  return child;
};
