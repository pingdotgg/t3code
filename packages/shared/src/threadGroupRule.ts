import type { ThreadGroupRule } from "@t3tools/contracts";

// Greedy `*` matching, at most pattern × value steps; a regex of many `.*` backtracks exponentially.
function matchesGlob(pattern: string, value: string): boolean {
  let p = 0;
  let v = 0;
  let star = -1;
  let resume = 0;
  while (v < value.length) {
    if (p < pattern.length && pattern[p] === "*") {
      star = p++;
      resume = v;
    } else if (p < pattern.length && pattern[p] === value[v]) {
      p++;
      v++;
    } else if (star !== -1) {
      p = star + 1;
      v = ++resume;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

const matchesAny = (value: string | null, patterns: ReadonlyArray<string> | undefined) =>
  value !== null &&
  (patterns ?? []).some((pattern) => matchesGlob(pattern.toLowerCase(), value.toLowerCase()));

export const lastPathSegment = (path: string) =>
  path
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .at(-1) ?? path;

/** True when the thread's branch or worktree matches the rule. A rule with no patterns never does. */
export function threadMatchesGroupRule(
  rule: ThreadGroupRule | undefined,
  thread: { readonly branch: string | null; readonly worktreePath: string | null },
): boolean {
  return (
    rule !== undefined &&
    (matchesAny(thread.branch, rule.branches) ||
      matchesAny(thread.worktreePath, rule.worktrees) ||
      matchesAny(thread.worktreePath && lastPathSegment(thread.worktreePath), rule.worktrees))
  );
}
