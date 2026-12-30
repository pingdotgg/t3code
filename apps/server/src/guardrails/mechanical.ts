import type { Rule } from "./schemas.ts";

export const testFile = /(?:[.-](?:dbtest|test|spec)\.|(?:^|\/)(?:test_|__tests__\/)|_test\.)/i;
export const sourceFile = /\.(?:[cm]?[jt]sx?|py|go|rb|rs|java|kt|php|vue|svelte)$/i;
export const guardFile = /-guard[^/]*\.(?:dbtest|test|spec)\.[^/]+$/i;
const read = /\b(?:readFile|readdir)(?:Sync)?\s*\(/;
const source =
  /(?:\.(?:[cm]?[jt]sx?|py|go)\b|(?:^|["'`/])src(?:\/|["'`])|\bSRC\b|\bsourceFiles?\b)/;
const pin = /Object\.keys\s*\([^;\n]{1,240}\)\s*\.sort\s*\(\s*\)/;
const assertion = /\b(?:assert(?:\.\w+)?|expect|to(?:Strict|Deep)?Equal)\s*\(/;
const escapeRegex = (s: string) => s.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");

export function mechanicalRules(banned: readonly string[]) {
  const imports = new RegExp(
    String.raw`\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["'](?:` +
      banned.map(escapeRegex).join("|") +
      `)["']`,
  );
  return {
    "no-guard-test-files": {
      title: "Guard test filename",
      reason: "Prefer a behavior test named for the feature.",
      file: guardFile,
    },
    "no-source-scraping-tests": {
      title: "Source-scraping test",
      reason: "Check observable behavior instead of inspecting source.",
      file: testFile,
      match: read,
      context: source,
    },
    "no-exact-api-key-pins": {
      title: "Exact key assertion",
      reason: "Assert the contract fields the caller relies on.",
      file: testFile,
      match: pin,
      context: assertion,
    },
    "no-banned-imports": {
      title: "Banned import",
      reason: "Use an allowed module for this repository.",
      file: sourceFile,
      match: imports,
    },
  } satisfies Record<typeof Rule.Type, MechanicalRule>;
}
export interface MechanicalRule {
  title: string;
  reason: string;
  file: RegExp;
  match?: RegExp;
  context?: RegExp;
}

export function matchLine(rule: MechanicalRule, path: string, lines: readonly string[]) {
  if (!rule.file.test(path)) return -1;
  if (!rule.match) return 0;
  return lines.findIndex(
    (line, index) =>
      rule.match?.test(line) &&
      (!rule.context ||
        rule.context.test(lines.slice(Math.max(0, index - 3), index + 4).join("\n"))),
  );
}
