// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- Git's helper runs before the server runtime starts.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

export const TOKEN_TIMEOUT_MS = 10_000;
export const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;

// A rooted path such as \bin\gh.exe still depends on the worktree's drive.
export function isWindowsGhExecutable(path: string | undefined): path is string {
  return (
    path !== undefined &&
    NodePath.win32.isAbsolute(path) &&
    NodePath.win32.parse(path).root.length > 1 &&
    NodePath.win32.basename(path).toLowerCase() === "gh.exe"
  );
}

/** Only the helper writes this to Git's private pipe. Never include gh output in errors. */
export function readGitCredential(account: string, windowsGh?: string): string | null {
  if (!LOGIN.test(account)) return null;
  let executable = "gh";
  if (process.platform === "win32") {
    if (!isWindowsGhExecutable(windowsGh)) return null;
    executable = windowsGh;
  }
  const result = NodeChildProcess.spawnSync(
    executable,
    ["auth", "token", "--hostname", "github.com", "--user", account],
    {
      env: { ...process.env, GH_DEBUG: "", GH_PROMPT_DISABLED: "1" },
      timeout: TOKEN_TIMEOUT_MS,
      killSignal: "SIGKILL",
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    },
  );
  if (result.error || result.status !== 0) return null;
  const token = result.stdout.trim();
  return token && !/[\r\n\0]/.test(token) ? `username=x-access-token\npassword=${token}\n\n` : null;
}
