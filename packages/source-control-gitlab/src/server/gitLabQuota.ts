import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import * as GitLabCli from "./GitLabCli.ts";

/** Kept free for reads a person is waiting for and for other tools on the same login. */
const RESERVE_RATIO = 0.25;
/** Each request sees the balance the ones before it left, so only this many can overshoot. */
const PACED_CONCURRENCY = 3;

/** Whether requests wait their turn and stop at the reserve. */
export const Paced = Context.Reference<boolean>(
  "@t3tools/source-control-gitlab/server/gitLabQuota/Paced",
  { defaultValue: () => false },
);

interface QuotaWindow {
  readonly reset: number;
  readonly resetAtMs: number;
  readonly remaining: number;
  readonly limit: number;
}

/** Splits `glab api --include` output, which puts the status line and headers before the body. */
function splitHeaders(stdout: string) {
  const separator = stdout.startsWith("HTTP/") ? /\r?\n\r?\n/.exec(stdout) : null;
  if (separator === null) return { headers: new Map<string, string>(), body: stdout };
  const headers = new Map<string, string>();
  for (const line of stdout.slice(0, separator.index).split("\n")) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  return { headers, body: stdout.slice(separator.index + separator[0].length) };
}

/** Null when the host sends no usable limit, as most self-managed ones do. */
function quotaFromHeaders(headers: ReadonlyMap<string, string>, nowMs: number): QuotaWindow | null {
  const number = (name: string) => Number(headers.get(name) || undefined);
  const limit = number("ratelimit-limit");
  const remaining = number("ratelimit-remaining");
  const reset = number("ratelimit-reset");
  // Measured on GitLab's clock, so a wrong local one cannot stretch the pause.
  const resetInMs = reset * 1_000 - Date.parse(headers.get("date") ?? "");
  return limit > 0 && remaining >= 0 && resetInMs > 0
    ? { reset, resetAtMs: nowMs + resetInMs, remaining, limit }
    : null;
}

export const make = Effect.gen(function* () {
  const turns = yield* Semaphore.make(PACED_CONCURRENCY);
  // By host: GitLab counts per user, and nothing in its answer names the user.
  const windows = new Map<string, QuotaWindow>();

  const paced = Effect.fn("GitLabQuota.paced")(function* (
    execute: GitLabCli.GitLabCli["Service"]["execute"],
    input: Parameters<GitLabCli.GitLabCli["Service"]["execute"]>[0],
  ) {
    const host = input.host?.toLowerCase() ?? "";
    const window = windows.get(host);
    if (
      window !== undefined &&
      window.resetAtMs > (yield* Clock.currentTimeMillis) &&
      window.remaining <= window.limit * RESERVE_RATIO
    ) {
      return yield* new GitLabCli.GitLabCliRateLimitError({
        operation: "execute",
        command: "glab",
        cwd: input.cwd,
        cause: null,
        deferredUntil: window.resetAtMs,
      });
    }
    const result = yield* execute({ ...input, args: [...input.args, "--include"] });
    const { headers, body } = splitHeaders(result.stdout);
    const seen = quotaFromHeaders(headers, yield* Clock.currentTimeMillis);
    const known = windows.get(host);
    // Answers can arrive out of order; within one window the balance only falls.
    if (
      seen !== null &&
      (known === undefined ||
        seen.reset > known.reset ||
        (seen.reset === known.reset && seen.remaining < known.remaining))
    ) {
      windows.set(host, seen);
    }
    return { ...result, stdout: body };
  }, turns.withPermits(1));

  return { paced };
});
