import type { Rule } from "./schemas.ts";

export const testFile = /(?:[.-](?:dbtest|test|spec)\.|(?:^|\/)(?:test_|__tests__\/)|_test\.)/i;
export const sourceFile = /\.(?:[cm]?[jt]sx?|py|go|rb|rs|java|kt|php|vue|svelte)$/i;
export const guardFile =
  /(?:[-_]guard[^/]*\.(?:dbtest|test|spec)\.[^/]+$|(?:^|\/)test_[^/]*guard[^/]*\.py$|[-_]guard[^/]*_test\.go$)/i;
export const sourcePath = /(?:\.(?:[cm]?[jt]sx?|py|go)\b|(?:^|\/)src(?:\/|$))/i;
export const tokens =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|\/(?<=[,(=:]\s*\/)(?:\\.|[^\\/\n])+\/[dgimsuvy]*|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;
export const binding = /\b(?:let|const|var)\s+(\w+)\s*=\s*[^;]{0,240}"SOURCE"/g;
export const readCall =
  /\b(?:readFile|readdir|ReadFile|ReadDir|open)(?:Sync)?\s*\(\s*(?:[\w.]+\s*\(\s*)?(?:[^;\n)]{0,240}"SOURCE"|(\w+)\s*[,)]?)/g;
export const keyPin = /\bObject\s*\.\s*keys\s*\([^;]{1,240}?\)\s*\.\s*sort\s*\(\s*\)/g;
export const assertion = /\b(?:assert(?:\.\w+)?|expect)\s*\([^;]{0,240}$/;
export const importCall =
  /\b(?:import(?:\s+[^;'"()]{1,300}?\s+from)?|(?:import|require)\s*\()\s*"BANNED"/g;

export function hasSibling(path: string, paths: ReadonlySet<string>) {
  return paths.has(path.replace(/\.(?:dbtest|test|spec)(?=\.[^.]+$)/i, ""));
}
export const mechanicalRules = {
  "no-guard-test-files": {
    title: "Guard test filename",
    reason: "Prefer a behavior test named for the feature.",
    file: guardFile,
  },
  "no-source-scraping-tests": {
    title: "Source-scraping test",
    reason: "Check observable behavior instead of inspecting source.",
    file: testFile,
  },
  "no-exact-api-key-pins": {
    title: "Exact key assertion",
    reason: "Assert the contract fields the caller relies on.",
    file: testFile,
  },
  "no-banned-imports": {
    title: "Banned import",
    reason: "Use an allowed module for this repository.",
    file: sourceFile,
  },
} satisfies Record<typeof Rule.Type, { title: string; reason: string; file: RegExp }>;

// Keep newlines while masking non-code so the standalone shell check reports the same lines.
export function mechanicalMatches(text: string, banned: readonly string[]) {
  const code = text.replace(tokens, (token) => {
    const value = token.slice(1, -1);
    const marker = token.startsWith("/")
      ? " "
      : banned.includes(value)
        ? '"BANNED"'
        : sourcePath.test(value)
          ? '"SOURCE"'
          : '"_"';
    return marker + "\n".repeat(token.split("\n").length - 1);
  });
  const bindings = new Set(Array.from(code.matchAll(binding), (m) => m[1]));
  const matches = new Map<typeof Rule.Type, Set<number>>();
  for (const [id, regex] of [
    ["no-source-scraping-tests", readCall],
    ["no-exact-api-key-pins", keyPin],
    ["no-banned-imports", importCall],
  ] as const) {
    const lines = new Set<number>();
    let line = 1,
      offset = 0;
    for (const match of code.matchAll(regex)) {
      if (id === "no-source-scraping-tests" && match[1] && !bindings.has(match[1])) continue;
      if (
        id === "no-exact-api-key-pins" &&
        !assertion.test(code.slice(Math.max(0, match.index - 260), match.index))
      )
        continue;
      line += code.slice(offset, match.index).split("\n").length - 1;
      offset = match.index;
      lines.add(line);
    }
    if (lines.size) matches.set(id, lines);
  }
  return matches;
}
