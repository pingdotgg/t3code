// oxlint-disable effecttsgo/node-builtin-import -- Spawns a detached helper directly so Linux relaunches avoid Electron's relauncher setting PR_SET_NO_NEW_PRIVS.
import * as NodeChildProcess from "node:child_process";
import * as Context from "effect/Context";

import { CLOSE_INHERITED_FDS_THEN_EXEC } from "./appImageRelaunch.ts";

export interface LinuxRelaunchTarget {
  readonly execPath: string;
  readonly args: ReadonlyArray<string>;
}

export interface LinuxRelaunchOptions extends LinuxRelaunchTarget {
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly waitForPid?: number | undefined;
}

// Keep pipe write ends referenced until exit so V8 GC cannot close them early while the
// single-instance lock is still held.
const pendingRelaunchPipes = new Set<NodeJS.WritableStream>();

// Electron's Linux relauncher (relauncher_linux.cc) sets PR_SET_NO_NEW_PRIVS, which is
// irreversible and inherited by descendants (breaking pkexec updates and sudo in terminals).
// Wait for stdin EOF (closed by the kernel on exit), wait until the exiting PID is no longer
// running, close inherited fds, and exec the target directly.
const WAIT_FOR_EXIT_AND_EXEC = `read -r; exec </dev/null; while IFS= read -r s < "/proc/$1/stat" 2>/dev/null; do case \${s##*) } in Z*|X*) break ;; esac; sleep 0.05 || sleep 1; done; shift; ${CLOSE_INHERITED_FDS_THEN_EXEC}`;

export function resolveLinuxRelaunchTarget(input: {
  readonly options?: {
    readonly execPath?: string;
    readonly args?: ReadonlyArray<string>;
  };
  readonly executablePath: string;
  readonly argv: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
}): LinuxRelaunchTarget {
  const appImagePath = input.env.APPIMAGE?.trim();
  const requestedExecPath = input.options?.execPath;
  // Re-exec the outer AppImage when relaunching itself rather than the ephemeral FUSE mount
  // path, while preserving an explicit different target (such as a channel switch).
  const execPath =
    requestedExecPath && requestedExecPath !== input.executablePath
      ? requestedExecPath
      : appImagePath || requestedExecPath || input.executablePath;
  return {
    execPath,
    args: input.options?.args ?? input.argv.slice(1),
  };
}

export function relaunchOnLinux(options: LinuxRelaunchOptions): NodeChildProcess.ChildProcess {
  const waitForPid = options.waitForPid ?? process.pid;
  const child = NodeChildProcess.spawn(
    "bash",
    [
      "-p",
      "-c",
      WAIT_FOR_EXIT_AND_EXEC,
      options.execPath,
      String(waitForPid),
      options.execPath,
      ...options.args,
    ],
    {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    },
  );
  child.on("error", () => undefined);
  const stdin = child.stdin;
  if (stdin) {
    pendingRelaunchPipes.add(stdin);
    const release = () => {
      pendingRelaunchPipes.delete(stdin);
    };
    stdin.on("error", release);
    stdin.on("close", release);
    (stdin as { unref?: () => void }).unref?.();
  }
  child.unref();
  return child;
}

export const LinuxRelaunch = Context.Reference<(options: LinuxRelaunchOptions) => void>(
  "@t3tools/desktop/electron/LinuxRelaunch",
  {
    defaultValue: () => relaunchOnLinux,
  },
);
