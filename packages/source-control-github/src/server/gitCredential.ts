// oxlint-disable effecttsgo/node-builtin-import -- This runs in Git's short-lived helper before the server runtime starts.
import * as NodeChildProcess from "node:child_process";

export const TOKEN_TIMEOUT_MS = 10_000;
export const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;

/** Only the helper writes this to Git's private pipe. Never include gh output in errors. */
export function readGitCredential(account: string): string | null {
  if (!LOGIN.test(account)) return null;
  const result = NodeChildProcess.spawnSync(
    "gh",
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
