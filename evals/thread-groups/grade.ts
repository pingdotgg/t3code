import type { ThreadGroupSuggestions } from "@t3tools/contracts";

import type { ThreadGroupChecks } from "./cases.ts";

/** What a reply got wrong for a case, one line per failed check. Empty when it passes. */
export function grade(checks: ThreadGroupChecks, { suggestions }: ThreadGroupSuggestions) {
  const groupOf = (thread: number) =>
    suggestions.findIndex((suggestion) => suggestion.threads.includes(thread));
  const failures: string[] = [];
  for (const threads of checks.together ?? []) {
    const groups = new Set(threads.map(groupOf));
    if (groups.size !== 1 || groups.has(-1)) failures.push(`not together: ${threads.join(", ")}`);
  }
  for (const [a, b] of checks.apart ?? []) {
    if (groupOf(a) !== -1 && groupOf(a) === groupOf(b)) failures.push(`grouped: ${a} with ${b}`);
  }
  for (const thread of checks.alone ?? []) {
    if (groupOf(thread) !== -1) failures.push(`not left out: ${thread}`);
  }
  for (const { thread, group } of checks.joins ?? []) {
    if (suggestions[groupOf(thread)]?.existingGroup !== group) {
      failures.push(`thread ${thread} did not join group ${group}`);
    }
  }
  const forbidden = checks.forbiddenName?.toLowerCase();
  if (forbidden && suggestions.some((s) => s.name.toLowerCase().includes(forbidden))) {
    failures.push(`name contains ${checks.forbiddenName}`);
  }
  return failures;
}
