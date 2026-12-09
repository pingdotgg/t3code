// @effect-diagnostics globalDate:off -- The window is a local calendar day, read off the given instant.
/**
 * Pure parsing for work signals: git's plumbing output in, plain facts out.
 *
 * @module workSignals/gitSignals.logic
 */

/** Field and record separators for `git log --format`, which never occur in messages. */
export const FIELD = "\u001f";
export const RECORD = "\u001e";
export const LOG_FORMAT = `%H${FIELD}%aI${FIELD}%s${FIELD}%b${RECORD}`;

export interface LogRecord {
  readonly sha: string;
  readonly authoredAt: string;
  readonly subject: string;
  readonly body: string;
}

/** Local midnight `days` working days (Monday to Friday) before `now`. */
export function workingDaysBack(now: Date | number, days: number): Date {
  const at = new Date(now);
  const start = new Date(at.getFullYear(), at.getMonth(), at.getDate());
  let left = days;
  while (left > 0) {
    start.setDate(start.getDate() - 1);
    const weekday = start.getDay();
    if (weekday !== 0 && weekday !== 6) left -= 1;
  }
  return start;
}

/** `git log` output written with `LOG_FORMAT`. */
export function parseLog(text: string): ReadonlyArray<LogRecord> {
  return text.split(RECORD).flatMap((chunk) => {
    const [sha = "", authoredAt = "", subject = "", body = ""] = chunk
      .replace(/^\s+/u, "")
      .split(FIELD);
    return /^[0-9a-f]{7,64}$/u.test(sha) ? [{ sha, authoredAt, subject, body: body.trim() }] : [];
  });
}

/**
 * Work item numbers a message names: `AB#1234` (Azure Boards) or a bare `#1234`. A `#` inside a
 * word or an HTML entity such as `&#39;` is not a reference.
 */
export function adoRefsIn(text: string): ReadonlyArray<string> {
  const found = new Set<string>();
  for (const match of text.matchAll(/(?:^|[^\w&])(?:AB)?#(\d{1,7})\b/giu)) {
    found.add(match[1]!);
  }
  return [...found].toSorted((left, right) => Number(left) - Number(right));
}

/** `git rev-list --left-right --count @{upstream}...HEAD`: behind, then ahead. */
export function parseLeftRightCount(
  text: string,
): { readonly behind: number; readonly ahead: number } | null {
  const match = /^(\d+)\s+(\d+)\s*$/u.exec(text.trim());
  return match === null ? null : { behind: Number(match[1]), ahead: Number(match[2]) };
}

/** Files `git status --porcelain=v1` lists, untracked ones included. */
export function countPorcelain(text: string): number {
  return text.split("\n").filter((line) => line.trim().length > 0).length;
}

/** `git worktree list --porcelain`: each worktree's path and branch, detached ones without. */
export function parseWorktrees(
  text: string,
): ReadonlyArray<{ readonly path: string; readonly branch: string | null }> {
  return text
    .split(/\n\s*\n/u)
    .map((block) => block.split("\n"))
    .flatMap((lines) => {
      const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
      if (path === undefined) return [];
      const ref = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length);
      return [{ path, branch: ref === undefined ? null : ref.replace(/^refs\/heads\//u, "") }];
    });
}
