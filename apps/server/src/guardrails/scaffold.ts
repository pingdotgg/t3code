import { under } from "./evidence.ts";
import { matchLine, mechanicalRules, type MechanicalRule } from "./mechanical.ts";
import { rules, type ExportInput, type Rule } from "./schemas.ts";

type Name = typeof Rule.Type;
export function precedent(
  files: Map<string, string>,
  banned: readonly string[],
  selected: readonly Name[] = rules,
) {
  const checks = mechanicalRules(banned);
  const matches = [];
  for (const [path, text] of files) {
    const lines = text.split("\n");
    for (const name of selected) {
      if (name === "no-banned-imports" && !banned.length) continue;
      const rule = checks[name];
      const index = matchLine(rule, path, lines);
      if (index >= 0)
        matches.push({
          path,
          name,
          title: rule.title,
          line: index + 1,
          text: lines[index] ?? "",
          category:
            name === "no-banned-imports"
              ? ("unasked_friction" as const)
              : ("code_police_test" as const),
        });
    }
  }
  return matches;
}

const common = String.raw`
function violation(rule, path, text) {
  if (!rule.file.test(path) || rule.allowed.has(path)) return false;
  if (!rule.match) return true;
  const lines = text.split("\n");
  return lines.some((line, i) => rule.match.test(line) &&
    (!rule.context || rule.context.test(lines.slice(Math.max(0, i - 3), i + 4).join("\n"))));
}
`;

const plugin = String.raw`
const root = fileURLToPath(new URL("./", import.meta.url));
export default {
  rules: Object.fromEntries(Object.entries(checks).map(([name, rule]) => [name, {
    meta: { type: "problem", schema: [] },
    create(context) {
      const path = relative(root, context.filename).split(sep).join("/");
      if (ignored(path) || path.startsWith("../")) return {};
      return {
        Program(node) {
          if (violation(rule, path, context.sourceCode.text)) {
            context.report({ node, message: rule.message });
          }
        }
      };
    }
  }]))
};
`;

const shell = String.raw`
const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."], { encoding: "utf8", maxBuffer: 16777216 });
for (const path of files.split("\0")) {
  if (!path || ignored(path) || !Object.values(checks).some(rule => rule.file.test(path))) continue;
  if (!existsSync(path) || !lstatSync(path).isFile()) continue;
  const text = readFileSync(path, "utf8");
  for (const [name, rule] of Object.entries(checks)) {
    if (violation(rule, path, text)) {
      console.error(path + ": " + name + " - " + rule.message);
      process.exitCode = 1;
    }
  }
}
GUARDRAIL_NODE
`;

export function scaffold(
  input: typeof ExportInput.Type,
  scope: string,
  eslint: boolean,
  selected: Name[],
  banned: string[],
  ignored: readonly string[],
  files: Map<string, string>,
) {
  const relative = (path: string) => (scope ? path.slice(scope.length + 1) : path);
  const matches = input.grandfatherExisting === false ? [] : precedent(files, banned, selected);
  const grandfatheredFilesByRule = Object.fromEntries(
    selected.map((name) => [
      name,
      matches
        .filter((m) => m.name === name)
        .map((m) => relative(m.path))
        .sort(),
    ]),
  );
  const checks = mechanicalRules(banned);
  const definitions = selected.map((name) => {
    const rule: MechanicalRule = checks[name];
    return (
      "  " +
      JSON.stringify(name) +
      ": {\n" +
      "    file: " +
      rule.file +
      ",\n" +
      (rule.match ? "    match: " + rule.match + ",\n" : "") +
      (rule.context ? "    context: " + rule.context + ",\n" : "") +
      "    message: " +
      JSON.stringify(rule.reason) +
      ",\n" +
      "    allowed: new Set(" +
      JSON.stringify(grandfatheredFilesByRule[name]) +
      ")\n  }"
    );
  });
  const excludes = ignored
    .map((p) => p.replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter((p) => !scope || under(p, scope))
    .map(relative);
  const header = eslint
    ? 'import { fileURLToPath } from "node:url";\nimport { relative, sep } from "node:path";\n'
    : '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\nnode --input-type=module <<\'GUARDRAIL_NODE\'\nimport { execFileSync } from "node:child_process";\nimport { existsSync, lstatSync, readFileSync } from "node:fs";\n';
  const content =
    header +
    "const checks = {\n" +
    definitions.join(",\n") +
    "\n};\nconst ignored = path => " +
    JSON.stringify(excludes) +
    '.some(p => path === p || path.startsWith(p + "/"));\n' +
    common +
    (eslint ? plugin : shell);
  const filename = eslint ? "guardrails.mjs" : "guardrails.sh";
  const prefix = scope ? scope + "/" : "";
  const configSnippet = eslint
    ? 'import guardrails from "./guardrails.mjs";\n// Add this entry to the flat config array\n{ plugins: { guardrails }, rules: ' +
      JSON.stringify(
        Object.fromEntries(selected.map((n) => ["guardrails/" + n, "error"])),
        null,
        2,
      ) +
      " }"
    : "sh ./guardrails.sh";
  const testSnippet = eslint ? "npx eslint ." : "sh ./guardrails.sh";
  const truncated =
    Buffer.byteLength(content) + Buffer.byteLength(JSON.stringify(grandfatheredFilesByRule)) >
    (input.detail === "full" ? 64000 : 24000);
  return {
    detectedStack: eslint ? ("eslint" as const) : ("hygiene-sh" as const),
    grandfatheredFilesByRule: truncated ? {} : grandfatheredFilesByRule,
    filesToCreate: truncated ? [] : [{ path: prefix + filename, content }],
    configSnippet: truncated ? "" : configSnippet,
    testSnippet: truncated ? "" : testSnippet,
    truncated,
    nextStep: truncated
      ? "Retry with full detail, fewer rules or a smaller scope. No partial allowlist was emitted."
      : "Review the per-rule exemptions. After approval, create the file and run the snippets from the scope directory.",
  };
}
