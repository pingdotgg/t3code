import { under } from "./evidence.ts";
import {
  mechanicalMatches,
  mechanicalRules,
  hasSibling,
  sourcePath,
  tokens,
  binding,
  readCall,
  keyPin,
  assertion,
  importCall,
} from "./mechanical.ts";
import { rules, type ExportInput, type Rule } from "./schemas.ts";

type Name = typeof Rule.Type;
export function precedent(
  files: Map<string, string>,
  banned: readonly string[],
  selected: readonly Name[] = rules,
  paths: ReadonlySet<string> = new Set(files.keys()),
) {
  const matches = [];
  for (const [path, text] of files) {
    const lines = text.split("\n");
    const found = mechanicalMatches(text, banned);
    for (const name of selected) {
      if (name === "no-banned-imports" && !banned.length) continue;
      const rule = mechanicalRules[name];
      if (!rule.file.test(path)) continue;
      const line =
        name === "no-guard-test-files"
          ? hasSibling(path, paths)
            ? undefined
            : 1
          : found.get(name)?.values().next().value;
      const index = (line ?? 0) - 1;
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
function applicable(name, rule, path) {
  if (!rule.file.test(path) || rule.allowed.has(path) || ignored(path)) return false;
  if (name !== "no-guard-test-files") return true;
  const sibling = path.replace(/\.(?:dbtest|test|spec)(?=\.[^.]+$)/i, "");
  return !lstatSync(resolve(root, sibling), { throwIfNoEntry: false })?.isFile();
}
`;

const plugin = String.raw`
const root = fileURLToPath(new URL("./", import.meta.url));
const key = node => node?.name ?? node?.property?.name ?? node?.property?.value;
function source(node, context, binding = true) {
  if (!node) return false;
  if (node.type === "Literal") return typeof node.value === "string" && sourcePath.test(node.value);
  if (node.type === "TemplateLiteral") return node.quasis.some(q => sourcePath.test(q.value.raw));
  if (node.type === "CallExpression" || node.type === "NewExpression")
    return node.arguments.some(arg => source(arg, context, false));
  if (node.type !== "Identifier" || !binding) return false;
  for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper) {
    const variable = scope.set.get(node.name);
    if (variable) return source(variable.defs[0]?.node?.init, context, false);
  }
  return false;
}

export default {
  rules: Object.fromEntries(Object.entries(checks).map(([name, rule]) => [name, {
    meta: { type: "problem", schema: [] },
    create(context) {
      const path = relative(root, context.filename).split(sep).join("/");
      if (isAbsolute(path) || path === ".." || path.startsWith("../") ||
          lstatSync(context.filename, { throwIfNoEntry: false })?.isSymbolicLink() ||
          !applicable(name, rule, path)) return {};
      const report = node => context.report({ node, message: rule.message });
      const checkImport = node => {
        const spec = node.source ?? node.arguments?.[0];
        if (banned.has(spec?.value)) report(node);
      };
      switch (name) {
        case "no-guard-test-files": return { Program: report };
        case "no-banned-imports": return {
          ImportDeclaration: checkImport,
          ImportExpression: checkImport,
          CallExpression(node) {
            if (node.callee.name === "require" || node.callee.type === "Import") checkImport(node);
          }
        };
        case "no-source-scraping-tests": return {
          CallExpression(node) {
            if (/^(?:readFile|readdir)(?:Sync)?$/.test(key(node.callee)) &&
                source(node.arguments[0], context)) report(node);
          }
        };
        case "no-exact-api-key-pins": return {
          CallExpression(node) {
            const keys = node.callee.object;
            if (key(node.callee) !== "sort" || node.arguments.length ||
                keys?.type !== "CallExpression" || key(keys.callee) !== "keys" ||
                keys.callee.object?.name !== "Object") return;
            for (let parent = node.parent; parent; parent = parent.parent) {
              if (parent.type === "CallExpression" &&
                  (["assert", "expect"].includes(parent.callee.name) ||
                   parent.callee.object?.name === "assert")) return report(node);
              if (parent.type === "ExpressionStatement") break;
            }
          }
        };
      }
    }
  }]))
};
`;

const shell = String.raw`
const root = process.cwd();
const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."], { encoding: "utf8", maxBuffer: 16777216 });
for (const path of files.split("\0")) {
  if (!path || !Object.values(checks).some(rule => rule.file.test(path))) continue;
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
  const code = readFileSync(path, "utf8").replace(tokens, token => {
    const value = token.slice(1, -1);
    const marker = token.startsWith("/") ? " " : banned.has(value) ? '"BANNED"' : sourcePath.test(value) ? '"SOURCE"' : '"_"';
    return marker + "\n".repeat(token.split("\n").length - 1);
  });
  const bindings = new Set(Array.from(code.matchAll(binding), m => m[1]));
  for (const [name, rule] of Object.entries(checks)) {
    if (!applicable(name, rule, path)) continue;
    const pattern = patterns[name];
    for (const match of pattern ? code.matchAll(pattern) : [{ index: 0 }]) {
      if (name === "no-source-scraping-tests" && match[1] && !bindings.has(match[1])) continue;
      if (name === "no-exact-api-key-pins" && !assertion.test(code.slice(Math.max(0, match.index - 260), match.index))) continue;
      const line = code.slice(0, match.index).split("\n").length;
      console.error(path + ":" + line + ": " + name + " - " + rule.message);
      process.exitCode = 1;
      break;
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
  paths: ReadonlySet<string>,
) {
  const relative = (path: string) => (scope ? path.slice(scope.length + 1) : path);
  const matches =
    input.grandfatherExisting === false ? [] : precedent(files, banned, selected, paths);
  const grandfatheredFilesByRule = Object.fromEntries(
    selected.map((name) => [
      name,
      matches
        .filter((m) => m.name === name)
        .map((m) => relative(m.path))
        .sort(),
    ]),
  );
  const definitions = selected.map((name) => {
    const rule = mechanicalRules[name];
    return (
      "  " +
      JSON.stringify(name) +
      ": { file: " +
      rule.file +
      ", message: " +
      JSON.stringify(rule.reason) +
      ", allowed: new Set(" +
      JSON.stringify(grandfatheredFilesByRule[name]) +
      ") }"
    );
  });
  const excludes = ignored
    .map((p) => p.replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter((p) => !scope || under(p, scope))
    .map(relative);
  const header = eslint
    ? 'import { fileURLToPath } from "node:url";\nimport { relative, sep, isAbsolute } from "node:path";\n'
    : '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\nnode --input-type=module <<\'GUARDRAIL_NODE\'\nimport { execFileSync } from "node:child_process";\nimport { readFileSync } from "node:fs";\n';
  const content =
    header +
    'import { lstatSync } from "node:fs";\nimport { resolve } from "node:path";\n' +
    "const banned = new Set(" +
    JSON.stringify(banned) +
    ");\nconst sourcePath = " +
    sourcePath +
    ";\n" +
    (eslint
      ? ""
      : "const tokens = " +
        tokens +
        ", binding = " +
        binding +
        ", assertion = " +
        assertion +
        ";\n" +
        'const patterns = { "no-source-scraping-tests": ' +
        readCall +
        ', "no-exact-api-key-pins": ' +
        keyPin +
        ', "no-banned-imports": ' +
        importCall +
        " };\n") +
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
    (input.detail === "full" ? 28000 : 20000);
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
